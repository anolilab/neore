import { api } from "@neore/backend/api";
import { isHostCapabilityAvailable } from "@neore/backend/source-control/capabilities";
import type { InboxSection, PullRequestSummary, QueueFact } from "@neore/backend/source-control/types";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useState } from "react";

import { useAction, useCRPC } from "@/lib/lunora/crpc";

import type { ReadFailureStatus } from "../components/failure-notice";
import type { HostInfo } from "../components/host-info";
import { retryFailedPage } from "./failed-pages";
import type { FACT_SECTIONS, PullRef, Queue, Sections, SkipRow } from "./queue";
import { availableSections, buildQueue, keyOf, startOfNextDay } from "./queue";
import { queueIsOlderThan, refreshQueue } from "./refresh-queue";
import { DEVELOP_QUERY_ROOT, READ, useDevelopUser, useInbox } from "./use-develop";

const MINUTE_MS = 60_000;

/** How old the lists may be on the way back to them before they are read again. */
const LIST_MAX_AGE_MS = 5000;

export interface SectionRead {
    failure: ReadFailureStatus | undefined;
    fetchNext: () => void;
    hasNext: boolean;
    isFetching: boolean;
    isFetchingNext: boolean;
    items: PullRequestSummary[];
    retry: () => void;
    section: InboxSection;
    status: "failed" | "off" | "ok" | "pending";
    /** What the host says matches; the list may stop earlier at its own ceiling. */
    total: number;
}

const useSectionRead = (section: InboxSection, offered: boolean, address: string | null): SectionRead => {
    const inbox = useInbox(offered ? section : undefined, address);
    const client = useQueryClient();
    const userId = useDevelopUser();
    const pages = inbox.data?.pages ?? [];
    const failed = pages.find((page) => page.status !== "ok");
    const items = [
        // Search is sorted by update time, so a request touched between two page loads shows on both: keep its first place.
        ...new Map(pages.flatMap((page) => (page.status === "ok" ? page.items : [])).map((item) => [keyOf(item.repository, item.number), item])).values(),
    ];
    const okPages = pages.flatMap((page) => (page.status === "ok" ? [page] : []));
    let status: SectionRead["status"] = "ok";

    if (!offered) {
        status = "off";
    } else if (inbox.isError || failed !== undefined) {
        status = "failed";
    } else if (inbox.isPending) {
        status = "pending";
    }

    return {
        failure: inbox.isError ? "host_error" : failed?.status,
        fetchNext: () => {
            void inbox.fetchNextPage();
        },
        hasNext: inbox.hasNextPage,
        isFetching: inbox.isFetching,
        isFetchingNext: inbox.isFetchingNextPage,
        items,
        retry: () => {
            void retryFailedPage(client, [DEVELOP_QUERY_ROOT, userId, "inbox", section, address], inbox.fetchNextPage);
        },
        section,
        status,
        total: okPages.at(-1)?.total ?? 0,
    };
};

/** Where the reasons stand: `none` where the host offers none, `failed` after a read that did not answer. */
export type FactsStatus = "failed" | "loading" | "none" | "ok";

/** The facts the queue is ordered by, for one list. */
const useFacts = (
    section: (typeof FACT_SECTIONS)[number],
    address: string | null,
    enabled: boolean,
): { facts: QueueFact[]; retry: () => void; status: FactsStatus } => {
    const getFacts = useAction(api.source_control.queue_functions.getQueueFacts);
    const userId = useDevelopUser();
    const query = useQuery({
        ...READ,
        enabled: enabled && userId !== undefined,
        queryFn: async () => {
            const answer = await getFacts({ ...(address !== null && { host: address }), section });

            return answer.status === "ok" ? answer.facts : null;
        },
        queryKey: [DEVELOP_QUERY_ROOT, userId, "queue-facts", section, address],
        staleTime: MINUTE_MS,
    });
    const retry = () => {
        void query.refetch();
    };

    if (!enabled) {
        return { facts: [], retry, status: "none" };
    }

    if (query.isError || query.data === null) {
        return { facts: [], retry, status: "failed" };
    }

    // An answer kept from before a read that is running again still stands: what it says is the last the host said.
    return query.data === undefined ? { facts: [], retry, status: "loading" } : { facts: query.data, retry, status: "ok" };
};

/** The clock, moved on every minute so a wait reads right and an ended skip comes back. */
const useMinuteNow = (): number => {
    const [now, setNow] = useState(() => Date.now());

    useEffect(() => {
        const timer = setInterval(() => setNow(Date.now()), MINUTE_MS);

        return () => clearInterval(timer);
    }, []);

    return now;
};

type SkipChange = "removed" | { until: number };

export interface SkipFailure {
    kind: "skip" | "unskip";
    title: string;
}

const useSkips = () => {
    const crpc = useCRPC();
    const client = useQueryClient();
    const userId = useDevelopUser();
    const rows = useQuery({ ...crpc.source_control.queue_functions.getSkips.queryOptions({}, { live: false }), enabled: userId !== undefined });
    const { mutateAsync: saveSkip } = useMutation(crpc.source_control.queue_functions.skipPullRequest.mutationOptions());
    const { mutateAsync: saveUnskip } = useMutation(crpc.source_control.queue_functions.unskipPullRequest.mutationOptions());
    // What the person just did, shown before the host has answered; dropped when it has, so a failed save leaves the list as it was.
    const [pending, setPending] = useState<Record<string, SkipChange>>({});
    const [failure, setFailure] = useState<SkipFailure | null>(null);

    const skips = useMemo((): SkipRow[] => {
        const byKey = new Map<string, SkipRow>((rows.data ?? []).map((row) => [keyOf(row.repository, row.number), row]));

        for (const [key, change] of Object.entries(pending)) {
            const [repo = "", number = "0"] = key.split("#", 2);

            if (change === "removed") {
                byKey.delete(key);
            } else {
                byKey.set(key, { number: Number(number), repository: repo, until: change.until });
            }
        }

        return [...byKey.values()];
    }, [pending, rows.data]);

    const settle = useCallback((key: string) => {
        setPending((current) => Object.fromEntries(Object.entries(current).filter(([other]) => other !== key)));
    }, []);

    const change = useCallback(
        async (entry: PullRef, next: SkipChange): Promise<boolean> => {
            const { key } = entry;
            const ref = { number: entry.number, repository: entry.repository };

            setFailure(null);
            setPending((current) => {
                return { ...current, [key]: next };
            });

            let saved = true;

            try {
                await (next === "removed" ? saveUnskip(ref) : saveSkip({ ...ref, until: next.until }));
                await client.invalidateQueries({ queryKey: crpc.source_control.queue_functions.getSkips.queryKey({}) });
            } catch {
                saved = false;
                setFailure({ kind: next === "removed" ? "unskip" : "skip", title: entry.title });
            }

            settle(key);

            return saved;
        },
        [client, crpc, saveSkip, saveUnskip, settle],
    );

    return {
        failure,
        // The day that ends the skip is the one of the press: the clock of the list can be a minute old.
        skip: (entry: PullRef) => change(entry, { until: startOfNextDay(Date.now()) }),
        skips,
        unskip: (entry: PullRef) => change(entry, "removed"),
    };
};

export interface ReviewQueue {
    /** Where the reasons stand over both lists that have them; a list that has none says `none`. */
    facts: { retry: () => void; status: FactsStatus };
    failure: SkipFailure | null;
    queue: Queue;
    reads: SectionRead[];
    /** Reads the lists and their reasons again now. */
    refresh: () => void;
    /** Reads the lists and their reasons again, but only when they are older than a few seconds: for the way back to the list. */
    refreshIfOld: () => void;
    /** No list is still loading. */
    settled: boolean;
    skip: (entry: PullRef) => Promise<void>;
    unskip: (entry: PullRef) => Promise<boolean>;
}

/**
 * The review queue of a host: its lists, the facts where the host offers them, and the person's skips. The first card stays where it was
 * shown while the facts arrive (`pinning`: only while the list is on the page).
 */
export const useReviewQueue = (host: HostInfo, address: string | null, pinning: boolean): ReviewQueue => {
    const offered = availableSections(host);
    const now = useMinuteNow();
    const client = useQueryClient();
    const userId = useDevelopUser();
    const read = [
        useSectionRead("needsMyReview", offered.includes("needsMyReview"), address),
        useSectionRead("mine", offered.includes("mine"), address),
        useSectionRead("readyToMerge", offered.includes("readyToMerge"), address),
        useSectionRead("drafts", offered.includes("drafts"), address),
    ];
    const reasons = isHostCapabilityAvailable(host.capabilities, "inbox.reasons");
    const needs = useFacts("needsMyReview", address, reasons && offered.includes("needsMyReview"));
    const mine = useFacts("mine", address, reasons && offered.includes("mine"));
    const { failure, skip: saveSkip, skips, unskip } = useSkips();
    const [pinned, setPinned] = useState<string | null>(null);
    const settled = read.every(({ status }) => status !== "pending");
    const sections: Sections = Object.fromEntries(read.map(({ items, section }) => [section, items]));
    const facts = [...needs.facts, ...mine.facts];
    const queue = buildQueue({ facts, now, pinned, sections, skips });
    const first = queue.queue[0];
    const parts = [needs, mine];
    let factsStatus: FactsStatus = "ok";

    if (parts.every((part) => part.status === "none")) {
        factsStatus = "none";
    } else if (parts.some((part) => part.status === "failed")) {
        factsStatus = "failed";
    } else if (parts.some((part) => part.status === "loading")) {
        factsStatus = "loading";
    }

    if (!pinning && pinned !== null) {
        setPinned(null);
    } else if (pinning && settled && first !== undefined && (pinned === null || queue.queue.every((entry) => entry.key !== pinned))) {
        setPinned(first.key);
    }

    // A skip the host refused puts the card back where it was, though the pin moved on while the skip was pending. The first card can be
    // skipped before the lists are all read, and then nothing is pinned yet.
    const skip = async (entry: PullRef): Promise<void> => {
        const wasFirst = entry.key === first?.key;

        if (!(await saveSkip(entry)) && wasFirst) {
            setPinned(entry.key);
        }
    };

    return {
        facts: {
            retry: () => {
                const failed = parts.filter((one) => one.status === "failed");

                for (const part of failed) {
                    part.retry();
                }
            },
            status: factsStatus,
        },
        failure,
        queue,
        reads: read,
        refresh: () => {
            void refreshQueue(client, userId);
        },
        refreshIfOld: () => {
            if (queueIsOlderThan(client, userId, LIST_MAX_AGE_MS, Date.now())) {
                void refreshQueue(client, userId);
            }
        },
        settled,
        skip,
        unskip,
    };
};
