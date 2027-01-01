import { api } from "@neore/backend/api";
import type { HostCapabilityReportInput } from "@neore/backend/source-control/capabilities";
import { isHostCapabilityAvailable } from "@neore/backend/source-control/capabilities";
import { skipToken, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useState } from "react";

import { useAction, useCRPC } from "@/lib/lunora/crpc";

import type { DismissReason, OpenCount, Shelves, Sources, SourceState, Store } from "./findings";
import { openCountOf, shelvesOf } from "./findings";
import { useDiscussions } from "./use-conversation";
import type { PullRequestAddress } from "./use-develop";
import { DEVELOP_QUERY_ROOT, useDevelopUser } from "./use-develop";
import { useReadToEnd } from "./use-read-to-end";
import { useReviewThreads } from "./use-review";

/** How long what the person just did is shown before the server's own answer, when that never says the same. */
const OVERLAY_MS = 5000;

type Overlay = Record<string, { at: number; note: string; reason: DismissReason; to: "dismissed" } | { at: number; to: "open" }>;

interface PagedRead {
    data: { pages: ReadonlyArray<{ hasMore?: boolean; status: string }> } | undefined;
    hasNextPage: boolean;
    isError: boolean;
    isPending: boolean;
}

/** `off` is the caller's to say: a host that has no such read. */
const stateOfPaged = (query: PagedRead): SourceState => {
    const pages = query.data?.pages ?? [];
    const read = pages.filter((page) => page.status === "ok").length;

    if (query.isError || (pages.length > 0 && read < pages.length)) {
        return read === 0 ? "failed" : "partial";
    }

    if (query.isPending || query.hasNextPage) {
        return "loading";
    }

    return "ready";
};

/** The host's own answer to a dismissal of a thread, in the parts the page words. */
export type ThreadOutcome = { kind: "failed"; reason: string | null; stage: "reply" | "resolve" | "unknown"; status: string } | { kind: "ok" };

const runThread = async (run: () => Promise<{ reason?: string | null; stage?: "reply" | "resolve"; status: string }>): Promise<ThreadOutcome> => {
    try {
        const outcome = await run();

        return outcome.status === "ok"
            ? { kind: "ok" }
            : { kind: "failed", reason: outcome.reason ?? null, stage: outcome.stage ?? "unknown", status: outcome.status };
    } catch {
        return { kind: "failed", reason: null, stage: "unknown", status: "failed" };
    }
};

const runFinding = async (run: () => Promise<{ status: string }>): Promise<string> => {
    try {
        const outcome = await run();

        return outcome.status;
    } catch {
        return "failed";
    }
};

const useFindingActions = ({
    address,
    client,
    crpc,
    overlay,
    userId,
}: {
    address: PullRequestAddress;
    client: ReturnType<typeof useQueryClient>;
    crpc: ReturnType<typeof useCRPC>;
    overlay: (update: (current: Overlay) => Overlay) => void;
    userId: string | undefined;
}) => {
    const dismissFinding = useMutation(crpc.source_control.findings_functions.dismissFinding.mutationOptions()).mutateAsync;
    const reopenFinding = useMutation(crpc.source_control.findings_functions.reopenFinding.mutationOptions()).mutateAsync;
    const addToReview = useMutation(crpc.source_control.findings_functions.addFindingToReview.mutationOptions()).mutateAsync;
    const dismissThread = useAction(api.source_control.findings_functions.dismissThread);
    const undoThread = useAction(api.source_control.findings_functions.undoThreadDismissal);

    const refreshStore = useCallback(
        async () => await client.invalidateQueries({ queryKey: crpc.source_control.findings_functions.getFindings.queryKey(address) }),
        [address, client, crpc],
    );
    const refreshHost = useCallback(
        async () =>
            await Promise.all([
                refreshStore(),
                ...["threads", "discussions", "merge"].map(
                    async (kind) => await client.invalidateQueries({ queryKey: [DEVELOP_QUERY_ROOT, userId, kind, address] }),
                ),
            ]),
        [address, client, refreshStore, userId],
    );

    /** `dismissed` or `open` once the server took it; another word when it did not, and the step shown meanwhile is taken back. */
    const setFinding = useCallback(
        async (findingId: string, change: { note: string; reason: DismissReason } | null): Promise<string> => {
            const at = Date.now();

            overlay((current) => {
                return { ...current, [findingId]: change === null ? { at, to: "open" } : { at, note: change.note, reason: change.reason, to: "dismissed" } };
            });

            const status = await runFinding(async () =>
                change === null
                    ? await reopenFinding({ ...address, findingId })
                    : await dismissFinding({ ...address, findingId, note: change.note, reason: change.reason }),
            );

            if (status !== "dismissed" && status !== "open") {
                overlay((current) => Object.fromEntries(Object.entries(current).filter(([id]) => id !== findingId)));
            }

            return status;
        },
        [address, dismissFinding, overlay, reopenFinding],
    );

    return {
        addToReview: useCallback(
            async (findingId: string, headSha: string): Promise<string> => {
                const status = await runFinding(async () => await addToReview({ ...address, findingId, headSha }));

                await refreshStore();

                return status;
            },
            [address, addToReview, refreshStore],
        ),
        dismissFinding: useCallback(
            async (findingId: string, reason: DismissReason, note: string) => await setFinding(findingId, { note, reason }),
            [setFinding],
        ),
        dismissThread: useCallback(
            async (input: { body: string; commentId: string; note: string; reason: DismissReason; threadId: string }): Promise<ThreadOutcome> => {
                const outcome = await runThread(async () => await dismissThread({ ...address, ...input }));

                await refreshHost();

                return outcome;
            },
            [address, dismissThread, refreshHost],
        ),
        reopenFinding: useCallback(async (findingId: string) => await setFinding(findingId, null), [setFinding]),
        undoThread: useCallback(
            async (threadId: string): Promise<ThreadOutcome> => {
                const outcome = await runThread(async () => await undoThread({ ...address, threadId }));

                await refreshHost();

                return outcome;
            },
            [address, refreshHost, undoThread],
        ),
    };
};

/**
 * What Neore found in a pull request and what people and bots left open on it, read from its three sources: the findings store, the review
 * threads and the comments on the whole change. The threads and the comments are read to their end; a source that is cut or failed is said,
 * never counted as complete. The tab's label, the shelf and the card's row all read the count from here.
 */
export const useFindings = ({
    address,
    capabilities,
    enabled = true,
    fallbackTitle,
}: {
    address: PullRequestAddress;
    capabilities: HostCapabilityReportInput;
    enabled?: boolean;
    fallbackTitle: string;
}) => {
    const crpc = useCRPC();
    const client = useQueryClient();
    const userId = useDevelopUser();
    const readsStore = isHostCapabilityAvailable(capabilities, "pullRequest.guide");
    const readsThreads = isHostCapabilityAvailable(capabilities, "review.read");
    const readsDiscussions = readsThreads && isHostCapabilityAvailable(capabilities, "review.resolveDiscussions");
    const storeQuery = useQuery(crpc.source_control.findings_functions.getFindings.queryOptions(enabled && readsStore ? address : skipToken));
    const threadsQuery = useReviewThreads(address, enabled && readsThreads);
    const discussionsQuery = useDiscussions(address, enabled && readsDiscussions);

    useReadToEnd(threadsQuery);
    useReadToEnd(discussionsQuery);

    const [overlay, setOverlay] = useState<Overlay>({});
    const serverFindings = storeQuery.data?.findings;

    // What the server says now is what the person did: their own step is dropped, or after a while when it never is.
    useEffect(() => {
        if (Object.keys(overlay).length === 0) {
            return undefined;
        }

        const now = Date.now();
        const settled = Object.entries(overlay).filter(
            ([id, change]) => serverFindings?.find((finding) => finding.id === id)?.state === change.to || now - change.at >= OVERLAY_MS,
        );

        if (settled.length > 0) {
            setOverlay((current) => Object.fromEntries(Object.entries(current).filter(([id]) => settled.every(([done]) => done !== id))));

            return undefined;
        }

        const timer = setTimeout(
            () =>
                setOverlay((current) => {
                    return { ...current };
                }),
            OVERLAY_MS,
        );

        return () => clearTimeout(timer);
    }, [overlay, serverFindings]);

    const store = useMemo((): Store | null => {
        const data = storeQuery.data ?? null;

        if (data === null || Object.keys(overlay).length === 0) {
            return data;
        }

        return {
            ...data,
            findings: data.findings.map((finding) => {
                const change = overlay[finding.id];

                if (change === undefined) {
                    return finding;
                }

                if (change.to === "open") {
                    const reopened = { ...finding, state: "open" as const };

                    delete reopened.dismissal;

                    return reopened;
                }

                return { ...finding, dismissal: { at: change.at, note: change.note, reason: change.reason }, state: "dismissed" as const };
            }),
        };
    }, [overlay, storeQuery.data]);

    const threadPages = threadsQuery.data?.pages;
    const discussionPages = discussionsQuery.data?.pages;
    const threads = useMemo(() => (threadPages ?? []).flatMap((page) => (page.status === "ok" ? page.threads : [])), [threadPages]);
    const discussions = useMemo(() => {
        const all = (discussionPages ?? []).flatMap((page) => (page.status === "ok" ? page.discussions : []));

        return [...new Map(all.map((discussion) => [discussion.id, discussion])).values()];
    }, [discussionPages]);
    const shelves: Shelves = useMemo(() => shelvesOf({ discussions, fallbackTitle, store, threads }), [discussions, fallbackTitle, store, threads]);

    const storeState = ((): SourceState => {
        if (!enabled || !readsStore) {
            return "off";
        }

        if (storeQuery.isError) {
            return "failed";
        }

        return storeQuery.isPending ? "loading" : "ready";
    })();
    const sources: Sources = {
        discussions: enabled && readsDiscussions ? stateOfPaged(discussionsQuery) : "off",
        store: storeState,
        threads: enabled && readsThreads ? stateOfPaged(threadsQuery) : "off",
    };
    const open: OpenCount = openCountOf(shelves, sources);
    const actions = useFindingActions({ address, client, crpc, overlay: setOverlay, userId });

    return {
        ...actions,
        discussions,
        open,
        reading: store?.reading ?? null,
        shelves,
        sources,
        store,
        threads,
    };
};
