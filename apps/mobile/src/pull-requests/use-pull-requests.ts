import { hostFor } from "@neore/backend/source-control/develop-hosts";
import { serverHostOf } from "@neore/backend/source-control/repo-address";
import type { InboxSection, PullComparison, PullRequestCommit, PullRequestRef, PullRequestSummary, ReviewThread } from "@neore/backend/source-control/types";

import { getClient } from "@/lib/lunora";

import { readThreadsPage } from "./files-api";
import type { GitHost, HostInfo, PullRequestSnapshot } from "./pull-requests-api";
import { comparisonKey, readCommitsPage, readHosts, readInboxPage, readSnapshot } from "./pull-requests-api";
import { pullRequestText } from "./text";
import type { HostPages, HostRead } from "./use-host-read";
import { useHostPages, useHostRead, useRetryOnRefresh } from "./use-host-read";

interface Hosts {
    hosts: ReadonlyArray<GitHost>;
    isUnread: boolean;
    /** The hosts are known, or are not to be had: until then no list is known to be the one the person means. */
    settled: boolean;
}

/** The Git hosts the account can read, the connector's first. */
export const useHosts = (pressed: number): Hosts => {
    const read = useHostRead<GitHost[]>("hosts", async (context) => await readHosts(getClient(), context));

    useRetryOnRefresh(pressed, read);

    const isUnread = read.data === undefined && read.failure !== undefined;

    return { hosts: read.data ?? [], isUnread, settled: read.data !== undefined || isUnread };
};

/**
 * The name and abilities of the host a repository is on. Until they are known its place is held by the address of its server, or by
 * neutral words, and nothing that needs an ability is offered. The same goes for a server the account has not connected.
 */
export const useHostInfo = (pressed: number, repo: string): { host: HostInfo | undefined; isUnread: boolean; label: string } => {
    const { hosts, isUnread } = useHosts(pressed);
    const host = hostFor(hosts, repo, undefined)?.host;

    return { host, isUnread, label: host?.label ?? serverHostOf(repo) ?? pullRequestText().hostFallback };
};

/** `host`: the server to list from, by its address; left out, the connector's host. */
export const useInbox = (section: InboxSection, host: string | undefined): HostPages<PullRequestSummary, number> => {
    const inbox = useHostPages<PullRequestSummary, number>(
        `inbox:${host ?? ""}:${section}`,
        async (page, context) => await readInboxPage(getClient(), { host, section }, page ?? 1, context),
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
