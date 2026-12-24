import type { InboxSection, PullComparison, PullRequestCommit, PullRequestRef, PullRequestSummary, ReviewThread } from "@neore/backend/source-control/types";

import { getClient } from "@/lib/lunora";

import { readThreadsPage } from "./files-api";
import type { HostInfo, PullRequestSnapshot } from "./pull-requests-api";
import { comparisonKey, readCommitsPage, readHostInfo, readInboxPage, readSnapshot } from "./pull-requests-api";
import { pullRequestText } from "./text";
import type { HostPages, HostRead } from "./use-host-read";
import { useHostPages, useHostRead, useRetryOnRefresh } from "./use-host-read";

/** The Git host's name and abilities. Until they are known its place is held by neutral words, and nothing that needs an ability is offered. */
export const useHostInfo = (pressed: number): { host: HostInfo | undefined; isUnread: boolean; label: string } => {
    const read = useHostRead<HostInfo>("host", async (context) => await readHostInfo(getClient(), context));

    useRetryOnRefresh(pressed, read);

    return { host: read.data, isUnread: read.data === undefined && read.failure !== undefined, label: read.data?.label ?? pullRequestText().hostFallback };
};

export const useInbox = (section: InboxSection): HostPages<PullRequestSummary, number> => {
    const inbox = useHostPages<PullRequestSummary, number>(
        `inbox:${section}`,
        async (page, context) => await readInboxPage(getClient(), section, page ?? 1, context),
    );
    // The host sorts by update time, so a pull request touched between two pages is on both: it keeps its first place.
    const seen = new Set<string>();
    const items = inbox.items.filter((item) => {
        const name = `${item.repository}#${String(item.number)}`;
        const isFirst = !seen.has(name);

        seen.add(name);

        return isFirst;
    });

    return { ...inbox, items };
};

export const usePullRequest = (address: PullRequestRef): HostRead<PullRequestSnapshot> =>
    useHostRead<PullRequestSnapshot>(`pull:${address.repository}#${address.number}`, async (context) => await readSnapshot(getClient(), address, context));

export const useCommits = (address: PullRequestRef, shown: PullComparison): HostPages<PullRequestCommit, number> =>
    useHostPages<PullRequestCommit, number>(
        `commits:${address.repository}#${address.number}:${comparisonKey(shown)}`,
        async (page, context) => await readCommitsPage(getClient(), address, shown, page ?? 1, context),
    );

export const useThreads = (address: PullRequestRef): HostPages<ReviewThread, string> =>
    useHostPages<ReviewThread, string>(
        `threads:${address.repository}#${address.number}`,
        async (after, context) => await readThreadsPage(getClient(), address, after, context),
    );
