import { api } from "@neore/backend/api";
import type { Id } from "@neore/backend/dataModel";
import type { QueryClient } from "@tanstack/react-query";
import { skipToken, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";

import { useAction, useCRPC } from "@/lib/lunora/crpc";

import type { PullRequestAddress } from "./use-develop";
import { commitsQueryKey, DEVELOP_QUERY_ROOT, filesQueryKey, useDevelopUser } from "./use-develop";

/** The time, moved on every half minute: whether a computer counts as online is read off it. */
export const useNow = (): number => {
    const [now, setNow] = useState(() => Date.now());

    useEffect(() => {
        const timer = setInterval(() => setNow(Date.now()), 30_000);

        return () => clearInterval(timer);
    }, []);

    return now;
};

/** The guide for the head the page shows: live, so it fills in as the job or the host turn finishes. */
export const useGuide = (address: PullRequestAddress, headSha: string, enabled: boolean) => {
    const crpc = useCRPC();

    return useQuery(crpc.source_control.guide_functions.getGuide.queryOptions(enabled ? { ...address, headSha } : skipToken));
};

/** What one guide head has cost so far: reads started, whether one succeeded, whether one is running. */
interface RefreshRecord {
    attempts: number;
    done: boolean;
    running: boolean;
}

/** A refresh that failed, or came back without a head, is tried again on a later visit, this many times in all. */
const MAX_REFRESH_ATTEMPTS = 3;

/** Guide heads already refreshed, per query client (the cache), so they survive the tab unmounting. */
const refreshedGuideHeads = new WeakMap<QueryClient, Map<string, RefreshRecord>>();

const isPullHeadKnown = (data: unknown): boolean => {
    const pull = data as { detail?: { headSha?: unknown }; status?: unknown } | undefined;

    return pull?.status === "ok" && typeof pull.detail?.headSha === "string";
};

/**
 * A guide is reserved under the head the host reported when it was started, which can be newer than the head this page
 * loaded. A guide for another head than the page's is therefore a reason to read the pull request again: if the page's
 * head moves it matches and the guide reads as current, and if it does not the guide is older.
 * The files and commits are read again with it: they are keyed by address alone, and the merge and review panels act on
 * the pull's head, so a head that moved under a diff loaded for the old one would let a reviewer act on a commit they never saw.
 * Remembered per user and pull request, so the same guide head on another pull request refreshes that one too. The record
 * belongs to the query client, not to the component, so leaving the tab and coming back to the same stale guide does not
 * read the pull request, files and commits a second time. A head counts as refreshed only once the reads came back and the
 * pull request's head is known; a failed read is tried again on a later visit, at most `MAX_REFRESH_ATTEMPTS` times, so a
 * guide that is simply older than the pull request does not read the host on every visit.
 */
export const useRefreshPullForOtherGuideHead = (
    address: PullRequestAddress,
    guideHeadSha: string | undefined,
    pageHeadSha: string,
    pageBaseBranch: string,
): void => {
    const queryClient = useQueryClient();
    const userId = useDevelopUser();
    // The head the page is on when a read ends, which can be a later one than when it started.
    const latestPageHead = useRef(pageHeadSha);
    const latestPageBase = useRef(pageBaseBranch);

    useEffect(() => {
        latestPageHead.current = pageHeadSha;
        latestPageBase.current = pageBaseBranch;
    });

    useEffect(() => {
        if (guideHeadSha === undefined || guideHeadSha === pageHeadSha) {
            return;
        }

        // The base branch is part of what was refreshed: a retarget with the same head is another comparison to read.
        const seenFor = (base: string) => `${String(userId)}|${address.repository}#${String(address.number)}|${guideHeadSha}|${base}`;
        const seen = seenFor(pageBaseBranch);

        const refreshed = refreshedGuideHeads.get(queryClient) ?? new Map<string, RefreshRecord>();

        refreshedGuideHeads.set(queryClient, refreshed);

        let record = refreshed.get(seen);

        if (!record) {
            record = { attempts: 0, done: false, running: false };
            refreshed.set(seen, record);
        }

        if (record.done || record.running || record.attempts >= MAX_REFRESH_ATTEMPTS) {
            return;
        }

        const current = record;
        const pullKey = [DEVELOP_QUERY_ROOT, userId, "pull", address];
        const keys = [pullKey, ...["files", "commits"].map((kind) => [DEVELOP_QUERY_ROOT, userId, kind, address])];

        current.attempts += 1;
        current.running = true;

        // Only a failure these reads made counts: a tab that is not open is not read again by an invalidation, and keeps whatever it failed with earlier.
        const startedAt = Date.now();

        void Promise.allSettled(keys.map(async (queryKey) => await queryClient.invalidateQueries({ queryKey })))
            .then(() => {
                // The files are cached per head commit: judge the entry of the head the page is on now, which an invalidation by the shorter
                // key also reaches. An error of an earlier head's files is not this revision's, and must not start the read again.
                // The revision is the one the pull request read just now names; the page's own head and base only stand in while it names none
                // (they are updated after a render, which can come after this read).
                const pull = queryClient.getQueryData(pullKey) as { detail?: { baseBranch?: string; baseSha?: string; headSha?: string } } | undefined;
                const head = pull?.detail?.headSha ?? latestPageHead.current;
                const base = pull?.detail?.baseBranch ?? latestPageBase.current;
                const baseSha = pull?.detail?.baseSha ?? "";
                const stateKeys = [pullKey, filesQueryKey(userId, address, head, base, baseSha), commitsQueryKey(userId, address, head, base, baseSha)];
                const failed = stateKeys.some((queryKey) => {
                    const state = queryClient.getQueryState(queryKey);

                    return state?.status === "error" && (state.errorUpdatedAt ?? 0) >= startedAt;
                });

                // The header was answered by this read: a refetch that paused (offline) or never ran leaves the cached pull request as it was, and a
                // head known from before is not the host's answer to this read, so the mismatched head is read again on a later visit.
                const answered = (queryClient.getQueryState(pullKey)?.dataUpdatedAt ?? 0) >= startedAt;

                current.done = !failed && answered && isPullHeadKnown(queryClient.getQueryData(pullKey));

                // A retarget this read found: the page moves to the base the read confirms, and that comparison was just read, so it is not read again.
                if (current.done && base !== pageBaseBranch && !refreshed.has(seenFor(base))) {
                    refreshed.set(seenFor(base), { attempts: current.attempts, done: true, running: false });
                }

                return undefined;
            })
            .finally(() => {
                current.running = false;
            });
    }, [address, guideHeadSha, pageBaseBranch, pageHeadSha, queryClient, userId]);
};

/** The computers the user paired and what each offers. Read only once the Guide tab is open. */
export const useGuideDevices = (enabled: boolean) => {
    const crpc = useCRPC();

    return useQuery({ ...crpc.devices.functions.listDevices.queryOptions({}), enabled });
};

export const useGuideActions = (address: PullRequestAddress) => {
    const crpc = useCRPC();
    const generate = useAction(api.source_control.guide_functions.generateGuide);
    const startHost = useAction(api.source_control.guide_host.startHostGuide);

    return {
        apply: useMutation(crpc.source_control.guide_functions.applyGuideProposal.mutationOptions()),
        dismiss: useMutation(crpc.source_control.guide_functions.dismissGuideProposal.mutationOptions()),
        mark: useMutation(crpc.source_control.guide_functions.markGuideStep.mutationOptions()),
        generate: useMutation({ mutationFn: async (input: { instructions: string }) => await generate({ ...address, ...input }) }),
        startHost: useMutation({
            mutationFn: async (input: { agentKey: string; deviceId: string; folderId: string; instructions: string }) =>
                await startHost({ ...address, ...input, deviceId: input.deviceId as Id<"devices"> }),
        }),
    };
};
