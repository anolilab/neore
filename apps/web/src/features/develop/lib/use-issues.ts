import { api } from "@neore/backend/api";
import type { IssueFilter, IssueRef } from "@neore/backend/source-control/issue-types";
import { serverHostOf } from "@neore/backend/source-control/repo-address";
import type { InfiniteData, QueryClient } from "@tanstack/react-query";
import { useInfiniteQuery, useQuery, useQueryClient } from "@tanstack/react-query";

import { useAction } from "@/lib/lunora/crpc";

import type { ReadFailureStatus } from "../components/failure-notice";
import { codedDenial, DEVELOP_QUERY_ROOT, READ, useDevelopGrant, useDevelopUser } from "./use-develop";

const MINUTE_MS = 60_000;

/** A read the host refused, or one not sent because it would be. Thrown, so a failed refresh keeps the rows already read. */
class IssueReadError extends Error {
    public readonly retryAt: number | undefined;

    public readonly status: ReadFailureStatus;

    public constructor(status: ReadFailureStatus, retryAt?: number) {
        super(`The issues could not be read: ${status}`);
        this.name = "IssueReadError";
        this.retryAt = retryAt;
        this.status = status;
    }
}

/** What to tell the person about a failed read. */
export const issueFailure = (error: unknown): { retryAt?: number; status: ReadFailureStatus } =>
    error instanceof IssueReadError ? { retryAt: error.retryAt, status: error.status } : { status: codedDenial(error) ?? "host_error" };

/** Failures that pass by themselves: what was read before is still the person's to see. Any other one says access is gone. */
export const isPassing = (status: ReadFailureStatus): boolean => status === "host_error" || status === "rate_limited";

/**
 * Until when the host takes no more requests. A read asked for in that time is refused here: typing into the search box while
 * limited must not keep spending on, or prolonging, the limit. Kept with the account's reads, so it goes when its connection does.
 */
const limitKey = (userId: string, server: string) => [DEVELOP_QUERY_ROOT, userId, "issue-limit", server];

/** What a limit counts for: one host's says nothing about another's. */
const limitedServerOf = (address: string): string => serverHostOf(address) ?? "";

const REPO_READS: ReadonlySet<unknown> = new Set(["issue", "issue-comments", "issues"]);

/**
 * Drops what was read of a repository the account can no longer see, but for the read that was just refused, which carries the
 * notice: another filter of the list, or an issue of it, would otherwise still answer from the cache.
 */
export const dropRepoReads = (queryClient: QueryClient, userId: string, repo: string, refusedKey: ReadonlyArray<unknown>): void => {
    const refused = JSON.stringify(refusedKey);

    queryClient.removeQueries({
        predicate: ({ queryKey }) => {
            const [root, account, kind, subject] = queryKey as [unknown, unknown, unknown, { repository?: string } | undefined];

            return (
                root === DEVELOP_QUERY_ROOT &&
                account === userId &&
                REPO_READS.has(kind) &&
                subject?.repository === repo &&
                JSON.stringify(queryKey) !== refused
            );
        },
    });
};

/** One read for `userId`: not sent while the host is known to refuse it, and never kept for an account that did not make it. */
export const readIssuesAs = async <T extends { readAs: string; status: string }>(
    queryClient: QueryClient,
    userId: string,
    read: () => Promise<T>,
    /** The host asked ({@link limitedServerOf}); empty for the connector's. */
    server = "",
): Promise<Extract<T, { status: "ok" }>> => {
    const until = queryClient.getQueryData<number>(limitKey(userId, server));

    if (until !== undefined && until > Date.now()) {
        throw new IssueReadError("rate_limited", until);
    }

    const answer = await read();

    // The session moved to another account while the read ran: what came back belongs to that one.
    if (answer.readAs !== userId) {
        throw new IssueReadError("host_error");
    }

    if (answer.status !== "ok") {
        const { retryAt } = answer as { retryAt?: number };

        if (answer.status === "rate_limited") {
            // A host that does not say how long still gets a pause.
            const pausedUntil = retryAt ?? Date.now() + MINUTE_MS;

            // Nothing on the page reads this entry, so it would be collected long before a pause of an hour is over.
            queryClient.setQueryDefaults(limitKey(userId, server), { gcTime: Math.max(0, pausedUntil - Date.now()) });
            queryClient.setQueryData(limitKey(userId, server), pausedUntil);
        }

        throw new IssueReadError(answer.status as ReadFailureStatus, retryAt);
    }

    return answer as Extract<T, { status: "ok" }>;
};

/** The account to read as. A connection that ends drops its cached reads, and subscribing to it here makes a mounted list let go of them. */
const useReader = (): string | undefined => {
    const userId = useDevelopUser();

    useDevelopGrant(userId);

    return userId;
};

export const useIssueList = (filter: IssueFilter | undefined) => {
    const listIssues = useAction(api.source_control.issue_functions.listIssues);
    const queryClient = useQueryClient();
    const userId = useReader();
    const queryKey = [DEVELOP_QUERY_ROOT, userId, "issues", filter];

    const read = async (after: string | null) => {
        try {
            return await readIssuesAs(
                queryClient,
                userId as string,
                async () => await listIssues({ ...(filter as IssueFilter), ...(after !== null && { after }) }),
                limitedServerOf((filter as IssueFilter).repository),
            );
        } catch (error) {
            if (!isPassing(issueFailure(error).status)) {
                dropRepoReads(queryClient, userId as string, (filter as IssueFilter).repository, queryKey);
            }

            throw error;
        }
    };

    type Page = Awaited<ReturnType<typeof read>>;

    const query = useInfiniteQuery({
        ...READ,
        enabled: filter !== undefined && userId !== undefined,
        queryFn: async ({ pageParam }) => await read(pageParam),
        initialPageParam: null as string | null,
        // The rows of the filter before stay, marked busy, until the new ones arrive: only for the same account and repository, and
        // only while they are still cached. A refusal drops them there, and the observer would hand them back all the same.
        placeholderData: (previous: InfiniteData<Page, string | null> | undefined, previousQuery) => {
            const [, previousUser, , previousFilter] = (previousQuery?.queryKey ?? []) as [unknown, unknown, unknown, IssueFilter | undefined];
            const isKept = previousQuery !== undefined && Object.is(queryClient.getQueryCache().get(previousQuery.queryHash), previousQuery);

            return isKept && previousUser === userId && previousFilter?.repository === filter?.repository ? previous : undefined;
        },
        getNextPageParam: (last: Page) => (last.hasMore ? last.endCursor : undefined),
        queryKey,
        staleTime: MINUTE_MS,
    });

    /** Asks again for what failed: the next page alone, or the list. Rows from before access was refused are dropped first. */
    const retryRead = async (): Promise<void> => {
        if (!isPassing(issueFailure(query.error).status)) {
            await queryClient.resetQueries({ exact: true, queryKey });
        } else if (query.isFetchNextPageError) {
            await query.fetchNextPage();
        } else {
            await query.refetch();
        }
    };

    return { ...query, retryRead };
};

export const useIssue = (address: IssueRef) => {
    const getIssue = useAction(api.source_control.issue_functions.getIssue);
    const queryClient = useQueryClient();
    const userId = useReader();
    const queryKey = [DEVELOP_QUERY_ROOT, userId, "issue", address];

    const read = async () => {
        try {
            return await readIssuesAs(queryClient, userId as string, async () => await getIssue(address), limitedServerOf(address.repository));
        } catch (error) {
            const { status } = issueFailure(error);

            // One issue that is not there says nothing about its repository.
            if (!isPassing(status) && status !== "not_found") {
                dropRepoReads(queryClient, userId as string, address.repository, queryKey);
            }

            throw error;
        }
    };

    const query = useQuery({
        ...READ,
        enabled: userId !== undefined,
        queryFn: read,
        queryKey,
        staleTime: MINUTE_MS,
    });

    const retryRead = async (): Promise<void> => {
        if (isPassing(issueFailure(query.error).status)) {
            await query.refetch();
        } else {
            await queryClient.resetQueries({ exact: true, queryKey });
        }
    };

    return { ...query, retryRead };
};

/** The comments after the ones the issue came with; nothing is read until the person asks for more (`fetchNextPage`). */
export const useMoreIssueComments = (address: IssueRef, after: string | null) => {
    const getComments = useAction(api.source_control.issue_functions.getIssueComments);
    const queryClient = useQueryClient();
    const userId = useReader();

    const read = async (cursor: string) =>
        await readIssuesAs(queryClient, userId as string, async () => await getComments({ ...address, after: cursor }), limitedServerOf(address.repository));

    type Page = Awaited<ReturnType<typeof read>>;

    return useInfiniteQuery({
        ...READ,
        enabled: false,
        queryFn: async ({ pageParam }) => await read(pageParam ?? ""),
        initialPageParam: after,
        getNextPageParam: (last: Page) => (last.comments.hasMore ? last.comments.endCursor : undefined),
        // By the cursor they continue from, so reading the issue again keeps the comments already loaded.
        queryKey: [DEVELOP_QUERY_ROOT, userId, "issue-comments", address, after],
        staleTime: Infinity,
    });
};

/** What the filters offer; read once a filter is opened, since most visits never open one. */
export const useIssueFilterOptions = (repo: string | undefined, wanted: boolean) => {
    const getOptions = useAction(api.source_control.issue_functions.getIssueFilterOptions);
    const queryClient = useQueryClient();
    const userId = useReader();

    const read = async () =>
        await readIssuesAs(queryClient, userId as string, async () => await getOptions({ repository: repo as string }), limitedServerOf(repo as string));

    return useQuery({
        ...READ,
        enabled: wanted && repo !== undefined && userId !== undefined,
        queryFn: read,
        queryKey: [DEVELOP_QUERY_ROOT, userId, "issue-options", repo],
        staleTime: 10 * MINUTE_MS,
    });
};

/** `host`: the server whose repositories are offered, `null` for the connector's host. */
export const useIssueRepositories = (wanted: boolean, host: string | null = null) => {
    const listRepositories = useAction(api.source_control.issue_functions.listIssueRepositories);
    const queryClient = useQueryClient();
    const userId = useReader();

    const read = async () =>
        await readIssuesAs(queryClient, userId as string, async () => await listRepositories(host === null ? {} : { host }), limitedServerOf(host ?? ""));

    return useQuery({
        ...READ,
        enabled: wanted && userId !== undefined,
        queryFn: read,
        queryKey: [DEVELOP_QUERY_ROOT, userId, "issue-repositories", host],
        staleTime: 10 * MINUTE_MS,
    });
};
