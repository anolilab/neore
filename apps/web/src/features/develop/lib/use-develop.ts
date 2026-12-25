import type { ReturnOf } from "@lunora/react";
import { api } from "@neore/backend/api";
import type { InboxSection } from "@neore/backend/source-control/types";
import { LIVE_META_KEY } from "@neore/client-runtime";
import type { QueryClient } from "@tanstack/react-query";
import { keepPreviousData, skipToken, useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";

import { useAuthSession } from "@/features/auth/hooks/use-auth-session";
import { createLunoraActionQueryOptions, useAction, useCRPC, useLunora } from "@/lib/lunora/crpc";

import { retryFailedPage } from "./failed-pages";
import { nextMergeReread } from "./merge-reread";

const MINUTE_MS = 60_000;

/** Every Develop query key starts with this, so disconnecting a host can drop what it left in the cache in one call. */
export const DEVELOP_QUERY_ROOT = "develop";

/**
 * Reads from the host cost API budget and never change under a subscription: cache a little, never go live, and
 * do not refetch on window focus, which would re-read every loaded page of a long list one after another.
 */
export const READ = { meta: { [LIVE_META_KEY]: false }, refetchOnWindowFocus: false, retry: false };

export interface PullRequestAddress {
    number: number;
    repository: string;
}

/**
 * The account the browser session holds now, read when a request starts and again when it is refused: a refusal that arrives after the
 * session moved to another account is no news about the account whose reads it would evict.
 */
const sessionAccount: { current: string | undefined } = { current: undefined };

/**
 * Whether a refused read speaks for the account whose cache it would evict. When the server says whose sign-in answered (`readAs`), that
 * proves whose access was denied, even if the session has moved to another account since. Without it, the session held that account when
 * the request started and still does.
 */
const refusalIsFor = (startedAs: string | undefined, cacheOf: string | undefined, readAs?: string): boolean =>
    readAs === undefined ? startedAs === cacheOf && sessionAccount.current === cacheOf : readAs === cacheOf;

/**
 * Whether a refusal was answered for another account than the one whose query it came back to: the server names the account that
 * answered (`readAs`), or, when it does not, the session moved since the request started. Such a refusal is no news about this account,
 * so it is neither cached as its denial nor allowed to evict what it has cached.
 */
const refusalIsForeign = (startedAs: string | undefined, userId: string | undefined, readAs?: string): boolean =>
    readAs === undefined ? startedAs !== userId || sessionAccount.current !== userId : readAs !== userId;

/**
 * The signed-in user's id. Every read here is private to that account, so it is part of each
 * cache key and nothing is fetched before it is known: another account on the same browser
 * can never be handed the previous one's results.
 */
export const useDevelopUser = (): string | undefined => {
    const account = useAuthSession().data?.user.id;

    useEffect(() => {
        sessionAccount.current = account;
    }, [account]);

    return account;
};

/** Which host Develop reads, what it can do, and whether it is connected. Fetched once the page opens. */
export const useDevelopHost = () => {
    const client = useLunora();
    const userId = useDevelopUser();

    // A grant another tab ends purges this client's host read too: a tab that only opened the setup checklist must not keep a connected result.
    // eslint-disable-next-line @typescript-eslint/no-use-before-define -- a function declared below, hoisted
    useWatchedClient(useQueryClient());
    // A grant that ends removes the account's cached reads; this render makes the mounted query look its key up again, so it holds
    // the empty entry that replaced them and not the result it was showing.
    // eslint-disable-next-line @typescript-eslint/no-use-before-define -- a function declared below, hoisted
    useDevelopGrant(userId);
    const options = createLunoraActionQueryOptions(client, api.source_control.functions.getDevelopHost, {});

    return useQuery({ ...READ, ...options, enabled: userId !== undefined, queryKey: [DEVELOP_QUERY_ROOT, userId, "host"], staleTime: 5 * MINUTE_MS });
};

/**
 * The query clients that have held Develop reads. The router keeps a client and its cache after a view unmounts, so a grant another tab
 * ends is purged from each of them, mounted view or not. Weak, so a client that is gone is not kept alive.
 */
const watchedClients = new Set<WeakRef<QueryClient>>();
const watchedSet = new WeakSet<QueryClient>();

/** Starts holding the client's Develop reads to the grant for as long as the client lives, and listens for another tab ending it. */
const useWatchedClient = (queryClient: QueryClient): void => {
    useEffect(() => {
        // eslint-disable-next-line @typescript-eslint/no-use-before-define -- a function declaration, hoisted; it opens the channel on first use
        channel();

        if (!watchedSet.has(queryClient)) {
            watchedSet.add(queryClient);
            watchedClients.add(new WeakRef(queryClient));
        }
    }, [queryClient]);
};

/** `host`: the server to list from, `null` for the connector's host. */
export const useInbox = (section: InboxSection | undefined, host: string | null = null) => {
    const getInbox = useAction(api.source_control.functions.getInbox);
    const userId = useDevelopUser();

    useWatchedClient(useQueryClient());
    // As in `useDevelopHost`: the inbox rows (private titles, repositories, authors) go with the grant they were read under.
    // eslint-disable-next-line @typescript-eslint/no-use-before-define -- a function declared below, hoisted
    useDevelopGrant(userId);

    return useInfiniteQuery({
        ...READ,
        enabled: section !== undefined && userId !== undefined,
        queryFn: async ({ pageParam }: { pageParam: number }) =>
            await getInbox({ ...(host !== null && { host }), page: pageParam, section: section as InboxSection }),
        initialPageParam: 1,
        getNextPageParam: (last: Awaited<ReturnType<typeof getInbox>>) => (last.status === "ok" && last.hasMore ? last.page + 1 : undefined),
        queryKey: [DEVELOP_QUERY_ROOT, userId, "inbox", section, host],
        staleTime: MINUTE_MS,
    });
};

/** What the read of a pull request answers. */
export type PullRequestRead = ReturnOf<typeof api.source_control.functions.getPullRequest>;

export const usePullRequest = (address: PullRequestAddress | undefined) => {
    const client = useLunora();
    const queryClient = useQueryClient();
    const userId = useDevelopUser();
    const options = createLunoraActionQueryOptions(client, api.source_control.functions.getPullRequest, address as PullRequestAddress);

    useWatchedClient(queryClient);
    // As in `useDevelopHost`: what the mounted read shows goes with the grant it was read under.
    // eslint-disable-next-line @typescript-eslint/no-use-before-define -- a function declared below, hoisted
    useDevelopGrant(userId);

    const queryKey = [DEVELOP_QUERY_ROOT, userId, "pull", address];
    const query = useQuery({
        ...READ,
        ...options,
        enabled: address !== undefined && userId !== undefined,
        queryKey,
        staleTime: MINUTE_MS,
    });

    // eslint-disable-next-line @typescript-eslint/no-use-before-define -- a function declaration below, hoisted
    return { ...query, response: responseOf(queryClient, queryKey) };
};

/** A later page was read at another comparison than the first: the pages are not combined. */
class ComparisonChangedError extends Error {
    constructor() {
        super("The comparison changed between pages");
        this.name = "ComparisonChangedError";
    }
}

/** The first commits page was read at another comparison than the key names: what the key holds is a superseded list. */
const supersededError = (): Error => new Error("The commits were read at another comparison than the header names");

/**
 * The commit lists whose first page was read at another comparison than their key names, by key, and the response each held then: the
 * rows are superseded until a newer response comes. Kept beyond the view (like the denials), since the read can find the mismatch
 * after the reviewer left Commits, and a return to the key must not show the rows.
 */
const supersededCommits = new Map<string, { count: number; query: WeakRef<object> | undefined }>();

/**
 * Whether the cached header already names another comparison than a read's: that read is then an obsolete one, and what it found says
 * nothing about the page now shown. The base commit counts when both sides name one: the base branch can advance with the head and
 * its name unchanged.
 */
const headerMovedOn = (header: unknown, read: { baseBranch: string; baseSha: string; headSha: string }): boolean => {
    const detail = (header as { detail?: { baseBranch: string; baseSha?: string; headSha: string }; status?: string } | undefined)?.detail;

    return (
        detail !== undefined &&
        (detail.headSha !== read.headSha ||
            detail.baseBranch !== read.baseBranch ||
            (detail.baseSha !== undefined && read.baseSha !== "" && detail.baseSha !== read.baseSha))
    );
};

/** The key of one comparison's commit list: a push, a force-push or a retarget reads the list again instead of answering from the earlier one. */
export const commitsQueryKey = (userId: string | undefined, address: PullRequestAddress | undefined, headSha: string, baseBranch: string, baseSha = "") => [
    DEVELOP_QUERY_ROOT,
    userId,
    "commits",
    address,
    headSha,
    baseBranch,
    baseSha,
];

export const usePullRequestCommits = (address: PullRequestAddress | undefined, headSha: string, baseBranch: string, enabled: boolean, baseSha = "") => {
    const getCommits = useAction(api.source_control.functions.getPullRequestCommits);
    const queryClient = useQueryClient();
    const userId = useDevelopUser();
    const queryKey = commitsQueryKey(userId, address, headSha, baseBranch, baseSha);
    const keyText = JSON.stringify(queryKey);
    // The comparison the first page of the read in progress names, per key: later pages are held to it, as the files' are.
    const firstReads = useRef(new Map<string, { baseBranch: string; baseSha: string; headSha: string }>());
    const sameAs = (left: { baseBranch: string; baseSha: string; headSha: string }, right: { baseBranch: string; baseSha: string; headSha: string }) =>
        left.baseBranch === right.baseBranch && left.baseSha === right.baseSha && left.headSha === right.headSha;
    const headerKey = [DEVELOP_QUERY_ROOT, userId, "pull", address];
    // Whether the cached header already names another comparison than this read's: this read is then an obsolete one.
    const supersededBy = (header: unknown): boolean => headerMovedOn(header, { baseBranch, baseSha, headSha });
    // eslint-disable-next-line @tanstack/query/exhaustive-deps -- the key is the one built above; the function reads its text for the read in progress
    const query = useInfiniteQuery({
        ...READ,
        enabled: enabled && address !== undefined && userId !== undefined,
        queryFn: async ({ pageParam }: { pageParam: number }) => {
            const cached = queryClient.getQueryData<{ pages: { comparison?: { baseBranch: string; baseSha: string; headSha: string } }[] }>(queryKey);
            const firstPage = cached?.pages[0];
            const baseline = pageParam > 1 ? (firstReads.current.get(keyText) ?? firstPage?.comparison) : undefined;
            // The grant this read starts under: a denial that arrives after it ended says nothing about the reads made since.
            // eslint-disable-next-line @typescript-eslint/no-use-before-define -- a module function, read when the function runs
            const startedUnder = readGrantOf(userId);
            // eslint-disable-next-line @typescript-eslint/no-use-before-define -- a module function, read when the function runs
            const grantEnded = () => readGrantOf(userId) !== startedUnder;
            const startedAs = sessionAccount.current;
            // The header on screen was read before the access went: a denial, thrown or returned, reads it again (whether or not this tab
            // is still open), so merging, editing and review submission wait for an answer instead of staying on over details this
            // account may no longer see.
            const page = await getCommits({ ...(address as PullRequestAddress), ...(baseline !== undefined && { expected: baseline }), page: pageParam }).catch(
                (error: unknown) => {
                    // eslint-disable-next-line @typescript-eslint/no-use-before-define -- a function declaration below, hoisted
                    const thrown = codedDenial(error);

                    if (thrown !== undefined && refusalIsForeign(startedAs, userId)) {
                        throw new Error("The commits were refused under another account than the session's");
                    }

                    if (thrown !== undefined && !grantEnded() && refusalIsFor(startedAs, userId)) {
                        // eslint-disable-next-line @typescript-eslint/no-use-before-define -- a module function, read when the function runs
                        evictDeniedReads(queryClient, userId, address, keyText, thrown);
                        // Recorded now, not by an effect that needs the tab mounted: the pages read before the denial go, so a reopened tab
                        // cannot show them beside a later failure of another kind. Empty pages (not a removed query) keep the response order.
                        queryClient.setQueryData(queryKey, { pageParams: [], pages: [] });

                        // eslint-disable-next-line @typescript-eslint/no-use-before-define -- a function declaration below, hoisted
                        const held = responseOf(queryClient, queryKey);

                        // eslint-disable-next-line @typescript-eslint/no-use-before-define -- a module function, read when the function runs
                        rememberPullDenial(`${String(userId)}|commits|${keyText}`, held.count, thrown, held.query);
                    }

                    throw error;
                },
            );

            // A refusal answered for another account is not cached as this account's denial: the observers would evict its caches for it.
            // eslint-disable-next-line @typescript-eslint/no-use-before-define -- a module constant, read when the function runs
            if (ACCESS_REFUSALS.has(page.status) && refusalIsForeign(startedAs, userId, page.readAs)) {
                throw new Error("The commits were refused under another account than the session's");
            }

            // eslint-disable-next-line @typescript-eslint/no-use-before-define -- a module constant, read when the function runs
            if (ACCESS_REFUSALS.has(page.status) && !grantEnded() && refusalIsFor(startedAs, userId, page.readAs)) {
                // eslint-disable-next-line @typescript-eslint/no-use-before-define -- a module function, read when the function runs
                evictDeniedReads(queryClient, userId, address, keyText, page.status as FilesFailure);
            }

            // A page read under another account than the session's is nothing to cache under this account.
            if (page.status === "ok" && page.readAs !== undefined && userId !== undefined && page.readAs !== userId) {
                throw new Error("The commits were read under another account than the session's");
            }

            // A page the host refused (it also answers a comparison that changed that way, on the first page too) means the header may be behind: read it again.
            // Not when the header on screen has since moved to another comparison than this read's: its answer is no news about the page
            // now shown, and the refresh would disable merging there for nothing.
            if (page.status === "host_error" && !grantEnded() && !supersededBy(queryClient.getQueryData(headerKey))) {
                void queryClient.invalidateQueries({ queryKey: [DEVELOP_QUERY_ROOT, userId, "pull", address] });
            }

            // A later page of a verified list that names no comparison (an older server) cannot be told from another revision's: it is not appended.
            if (page.status === "ok" && page.comparison === undefined && baseline !== undefined) {
                throw new ComparisonChangedError();
            }

            if (page.status === "ok" && page.comparison !== undefined) {
                // A page read at another comparison than the header names is not cached under the header's key: the header is read again.
                if (
                    pageParam === 1 &&
                    (page.comparison.headSha !== headSha ||
                        page.comparison.baseBranch !== baseBranch ||
                        (baseSha !== "" && page.comparison.baseSha !== baseSha))
                ) {
                    // A read made under a grant that has ended says nothing about the header or the rows of the grant now in use.
                    if (!grantEnded() && !supersededBy(queryClient.getQueryData(headerKey))) {
                        void queryClient.invalidateQueries({ queryKey: [DEVELOP_QUERY_ROOT, userId, "pull", address] });
                    }

                    if (!grantEnded()) {
                        // The rows the key holds now stay hidden until a read brings a response after them, whatever fails in between.
                        // eslint-disable-next-line @typescript-eslint/no-use-before-define -- a function declaration below, hoisted
                        const held = responseOf(queryClient, queryKey);

                        supersededCommits.set(keyText, { count: held.count, query: held.query === undefined ? undefined : new WeakRef(held.query) });
                    }

                    throw supersededError();
                }

                if (pageParam === 1) {
                    firstReads.current.set(keyText, page.comparison);
                } else if (baseline === undefined || !sameAs(baseline, page.comparison)) {
                    // A force-push or retarget came between the pages: they are not combined, the list starts over.
                    throw new ComparisonChangedError();
                }
            }

            return page;
        },
        initialPageParam: 1,
        getNextPageParam: (last: Awaited<ReturnType<typeof getCommits>>) => (last.status === "ok" && last.hasMore ? last.page + 1 : undefined),
        queryKey,
        staleTime: MINUTE_MS,
    });
    const restart = query.isError && query.error instanceof ComparisonChangedError;
    const { dataUpdatedAt, errorUpdatedAt, isFetching } = query;
    // eslint-disable-next-line @typescript-eslint/no-use-before-define -- a function declaration below, hoisted
    const response = responseOf(queryClient, queryKey);
    const refusedNow = query.data?.pages.flatMap((read) =>
        // eslint-disable-next-line @typescript-eslint/no-use-before-define -- a module constant, read when the effect runs
        ACCESS_REFUSALS.has(read.status) && (read.readAs === undefined || read.readAs === userId) ? [read.status] : [],
    )[0] as FilesFailure | undefined;
    // eslint-disable-next-line @typescript-eslint/no-use-before-define -- a function declaration below, hoisted
    const thrownDenial = query.isError ? codedDenial(query.error) : undefined;
    const deniedNow = thrownDenial ?? refusedNow;
    // A thrown denial stands until a read brings a response: a retry that then fails another way does not bring the commits back. It is
    // kept beyond this view, like the pull request's: the query still holds the rows read before it, and a reopened view must not show them.
    const denialOwner = `${String(userId)}|commits|${keyText}`;
    const refused = deniedNow !== undefined;
    // eslint-disable-next-line @typescript-eslint/no-use-before-define -- a function declaration below, hoisted
    const denial = deniedNow ?? pullDenialOf(denialOwner, response.count, response.query, query.data?.pages.every((read) => read.status === "ok") === true);

    useEffect(() => {
        // Recorded against the response held at the time: a denial after access came back (a newer response) is a new one.
        if (thrownDenial !== undefined) {
            // eslint-disable-next-line @typescript-eslint/no-use-before-define -- a module constant, read when the effect runs
            rememberPullDenial(denialOwner, response.count, thrownDenial, response.query);
        }
    }, [denialOwner, response.count, response.query, thrownDenial]);

    // An account that may not read the commits is shown none of them: what was cached for this pull request under other comparisons goes
    // too, so a pull request that returns to one of them does not bring a denied commit back.
    useEffect(() => {
        if (refused || denial !== undefined) {
            queryClient.removeQueries({
                predicate: (cached) => JSON.stringify(cached.queryKey) !== keyText,
                queryKey: [DEVELOP_QUERY_ROOT, userId, "commits", address],
            });
        }
    }, [address, denial, keyText, queryClient, refused, userId]);

    useEffect(() => {
        if (!isFetching) {
            firstReads.current.delete(keyText);
        }
    }, [dataUpdatedAt, errorUpdatedAt, isFetching, keyText]);

    useEffect(() => {
        if (restart) {
            void queryClient.resetQueries({ queryKey: JSON.parse(keyText) as unknown[] });
        }
    }, [keyText, queryClient, restart]);

    // A read that found the host at another comparison than the key names leaves the rows cached under the key where they were: they are
    // the superseded comparison's. They are not shown (nor offered for copying) until a read at the key's comparison brings a response,
    // not even beside a later failure of another kind, and they are not served when the pull request comes back to the key.
    // The mark is a module-level record, not this view's: a read that finds the mismatch after the view was left still hides the rows
    // when it is opened again with the header on the old comparison.
    const mark = supersededCommits.get(keyText);
    const superseded = mark !== undefined && response.query === mark.query?.deref() && response.count <= mark.count;

    useEffect(() => {
        if (mark !== undefined && !superseded) {
            supersededCommits.delete(keyText);
        }
    }, [keyText, mark, superseded]);

    useEffect(
        () => () => {
            if (supersededCommits.has(keyText)) {
                queryClient.removeQueries({ exact: true, queryKey: JSON.parse(keyText) as unknown[] });
            }
        },
        [keyText, queryClient],
    );

    return {
        ...query,
        data: superseded ? undefined : query.data,
        denial,

        /**
         * Asks the host again for the page that failed, whether it threw or came back refused: refreshing the pages already listed would
         * clear the notice and leave it missing. A denial, a failed refresh of the whole list, a list held as superseded, or a refused first page starts over at page one.
         */
        retry: async () => {
            const pages = query.data?.pages ?? [];
            const refusedNext = !query.isError && pages.length > 1 && pages.at(-1)?.status !== "ok";

            // Rows hidden as superseded are never brought back by filling in a page after them: that list starts over at page one.
            if (denial === undefined && !superseded && (query.isFetchNextPageError || refusedNext)) {
                await retryFailedPage(queryClient, queryKey, query.fetchNextPage);

                return;
            }

            await query.refetch();
        },
    };
};

/**
 * Which grant of the host's access the cached reads were made under; a disconnect starts a new one. The epoch is per account: a
 * disconnect that names accounts moves only theirs, so another account's review keeps its unsaved text. `all` moves for an end that
 * names no account.
 */
const grantState = { all: 0, byAccount: new Map<string, number>() };
const grantTab: { channel: BroadcastChannel | undefined } = { channel: undefined };
const grantListeners = new Set<() => void>();
const subscribeGrant = (listener: () => void) => {
    // eslint-disable-next-line @typescript-eslint/no-use-before-define -- a function declaration, hoisted; it opens the channel on first use
    channel();
    grantListeners.add(listener);

    return () => {
        grantListeners.delete(listener);
    };
};
const readGrantOf = (account: string | undefined): number => grantState.all + (account === undefined ? 0 : (grantState.byAccount.get(account) ?? 0));

/** The account the last mounted Develop consumer saw: what is known when the session store itself says nothing. */
export const lastSeenAccount = (): string | undefined => sessionAccount.current;

/** Whether `account` is still under `grant`: the epoch a confirmation was made under has not moved since (a disconnect moves it). */
export const isGrantCurrent = (account: string | undefined, grant: number): boolean => readGrantOf(account) === grant;

/**
 * Which response a query holds: how many reads it has answered, and which query it is. Responses are ordered by that count, never by
 * the clock (two answers can share a timestamp, and a clock can run back). A query that was dropped and built again starts counting
 * over, so the count alone cannot be compared with one from before: the query itself is kept along with it.
 */
export interface HeldResponse {
    count: number;
    query: object | undefined;
}

const responseOf = (queryClient: QueryClient, queryKey: ReadonlyArray<unknown>): HeldResponse => {
    const query = queryClient.getQueryCache().find({ exact: true, queryKey });

    return { count: query?.state.dataUpdateCount ?? 0, query };
};

type PullDenial = "forbidden" | "needs_reconnect" | "not_connected" | "not_found" | "signed_out";

const isPullDenial = (failure: string): failure is PullDenial => ["forbidden", "needs_reconnect", "not_connected", "not_found", "signed_out"].includes(failure);

/**
 * A denied read leaves nothing of the pull request's files or commits behind, whichever comparison they were read at: the eviction
 * runs in the query function, so it does not wait for a view that may be gone by the time the denial arrives. Only the read that was
 * just denied stays (`keepKeyText`), to carry the notice.
 *
 * A denial of the same account and grant always evicts, whatever the header's update count: that count says when a response entered the
 * cache, not that the host authorised it after the denial. The text typed in the tab is kept by the view, whose stores outlive the denial.
 */
const evictDeniedReads = (
    queryClient: QueryClient,
    userId: string | undefined,
    address: PullRequestAddress | undefined,
    keepKeyText: string,
    failure: FilesFailure,
): void => {
    for (const kind of ["files", "commits"]) {
        queryClient.removeQueries({
            predicate: (cached) => JSON.stringify(cached.queryKey) !== keepKeyText,
            queryKey: [DEVELOP_QUERY_ROOT, userId, kind, address],
        });
    }

    // The header cached before the access went still holds the private title, description, author and branches: it is marked denied now, so
    // the page shows the denial whether the read that follows is paused, rate limited or fails. A read that brings a response replaces the mark.
    const headerKey = [DEVELOP_QUERY_ROOT, userId, "pull", address];

    if (queryClient.getQueryData(headerKey) !== undefined) {
        queryClient.setQueryData(headerKey, { status: failure === "signed_out" ? "forbidden" : failure });

        // Remembered for every denial the page words (not only a ended session): a refetch that fails with a passing error before the view
        // renders the header written above must not bring the retained private page back.
        if (isPullDenial(failure) && address !== undefined && userId !== undefined) {
            const held = responseOf(queryClient, headerKey);

            // eslint-disable-next-line @typescript-eslint/no-use-before-define -- a module function, read when the function runs
            rememberPullDenial(`${userId}|${address.repository}#${String(address.number)}|${String(readGrantOf(userId))}`, held.count, failure, held.query);
        }
    }

    void queryClient.invalidateQueries({ queryKey: headerKey });

    // A mounted Files view may be showing a comparison this just removed, and keeps what it retained in state: it is told, so it drops
    // those patches and reads its own comparison again, even when the header refresh that follows is refused.
    // eslint-disable-next-line @typescript-eslint/no-use-before-define -- a module function, read when the function runs
    noteFilesDenial({ failure, key: keepKeyText, owner: sameAccountAndPullRequestKey(userId, address, readGrantOf(userId)), thrown: false });
};

/**
 * Pull requests a read was refused for with a denial (by account, pull request and grant), and the response the query held at the
 * time. It outlives the view: a reopened view finds the query still holding that response, and must not show it.
 */
const deniedPulls = new Map<string, { at: number; query: WeakRef<object> | undefined; status: PullDenial }>();

/** The unresolved file denials by account, pull request and grant (the owner is that triple as JSON). A grant that ends for an account forgets that account's. */
const deniedFiles = new Map<string, FilesDenial>();

/** Counts the file denials noted from outside a view's own read, so a mounted Files view finds out about one. */
const filesDenialClock = { listeners: new Set<() => void>(), seen: 0 };
const subscribeFilesDenials = (listener: () => void) => {
    filesDenialClock.listeners.add(listener);

    return () => {
        filesDenialClock.listeners.delete(listener);
    };
};
const filesDenialsSeen = () => filesDenialClock.seen;

function noteFilesDenial(denial: FilesDenial): void {
    deniedFiles.set(denial.owner, denial);
    filesDenialClock.seen += 1;

    for (const listener of filesDenialClock.listeners) {
        listener();
    }
}

export const rememberPullDenial = (owner: string, at: number, status: PullDenial, query?: object): void => {
    deniedPulls.set(owner, { at, query: query === undefined ? undefined : new WeakRef(query), status });
};

/**
 * The denial recorded for this pull request, unless a read has brought a response since. A newer response clears it only when it
 * authorizes the read (`authorized`): a rate limit or a host error says nothing about access.
 */
export const pullDenialOf = (owner: string, count: number, query?: object, authorized = true): PullDenial | undefined => {
    const denial = deniedPulls.get(owner);

    if (denial === undefined) {
        return undefined;
    }

    // Another query than the one that held the response at the denial holds nothing from before it.
    if (denial.query !== undefined && denial.query.deref() !== query) {
        return undefined;
    }

    if (count <= denial.at || !authorized) {
        return denial.status;
    }

    // A read that authorized the pull request after the denial ends it for good: a later rate limit or host error must not bring it back.
    deniedPulls.delete(owner);

    return undefined;
};

/** The grant the Develop reads were made under: it changes when a connector that backs Develop is disconnected. */
export const useDevelopGrant = (account?: string): number => {
    const read = useCallback(() => readGrantOf(account), [account]);

    return useSyncExternalStore(subscribeGrant, read, read);
};

/** Another tab of this browser ends the grant too (a disconnect, a sign-out): what this tab keeps of it goes as well. */
const tabId = Math.random().toString(36).slice(2);

/** Forgets the remembered denials of one account: the owner of each starts with it. */
const forgetDenialsOf = (account: string): void => {
    for (const owner of deniedPulls.keys()) {
        if (owner.startsWith(`${account}|`)) {
            deniedPulls.delete(owner);
        }
    }

    for (const owner of deniedFiles.keys()) {
        if (owner.startsWith(`[${JSON.stringify(account)},`)) {
            deniedFiles.delete(owner);
        }
    }

    for (const key of supersededCommits.keys()) {
        if (key.startsWith(`[${JSON.stringify(DEVELOP_QUERY_ROOT)},${JSON.stringify(account)},`)) {
            supersededCommits.delete(key);
        }
    }
};

const bumpGrant = (remote = false, accounts?: ReadonlyArray<string>): void => {
    // Another tab ended it: what this tab cached under the grant goes too, since the denials it just forgot were what hid it. A grant
    // that ended for named accounts leaves every other account's reads alone.
    if (remote) {
        for (const ref of watchedClients) {
            const client = ref.deref();

            if (client === undefined) {
                watchedClients.delete(ref);

                continue;
            }

            const named = accounts ?? [undefined];

            for (const account of named) {
                client.removeQueries({ queryKey: account === undefined ? [DEVELOP_QUERY_ROOT] : [DEVELOP_QUERY_ROOT, account] });
            }
        }
    }

    // The epoch moves whether or not this tab holds reads: a submit paused in this tab still carries the grant it was confirmed under.
    if (accounts === undefined || accounts.length === 0) {
        grantState.all += 1;
        deniedPulls.clear();
        deniedFiles.clear();
        supersededCommits.clear();
    } else {
        const ended = new Set(accounts);

        for (const account of ended) {
            grantState.byAccount.set(account, (grantState.byAccount.get(account) ?? 0) + 1);
            // Only the named accounts' denials are forgotten.
            forgetDenialsOf(account);
        }
    }

    for (const listener of grantListeners) {
        listener();
    }
};

/** The channel the tabs tell each other on, opened when first needed. A channel that listens must not keep a Node process alive. */
function channel(): BroadcastChannel | undefined {
    if (grantTab.channel === undefined && typeof BroadcastChannel !== "undefined") {
        grantTab.channel = new BroadcastChannel("neore-develop-grant");
        (grantTab.channel as { unref?: () => void }).unref?.();
        grantTab.channel.addEventListener("message", (event: MessageEvent<{ accounts?: string[]; from?: string }>) => {
            if (event.data?.from !== tabId) {
                bumpGrant(true, Array.isArray(event.data?.accounts) && event.data.accounts.length > 0 ? event.data.accounts : undefined);
            }
        });
    }

    return grantTab.channel;
}

/** Tells the other tabs of this browser that the grant ended (for the named accounts, or for every one when none is named), without touching this tab's own reads. */
const announceDevelopGrantEnd = (accounts?: ReadonlyArray<string>): void => {
    channel()?.postMessage({ ...(accounts !== undefined && accounts.length > 0 && { accounts }), from: tabId });
};

/**
 * Ends the grant every mounted Develop read was made under: the lists they keep on screen (the pages kept while a newer revision
 * loads) belong to it and stop showing at once, instead of lingering after the cache is purged.
 */
export const endDevelopGrant = (accounts?: ReadonlyArray<string>): void => {
    announceDevelopGrantEnd(accounts);
    bumpGrant(false, accounts);
};

/** Identifies the account, pull request and grant a file list belongs to. */
const sameAccountAndPullRequestKey = (userId: string | undefined, address: PullRequestAddress | undefined, grant = 0): string =>
    JSON.stringify([userId, address, grant]);

/** Whether a cached query key belongs to the same account and pull request, so its data may stand in while the new one loads. */
export const sameAccountAndPullRequest = (
    queryKey: ReadonlyArray<unknown> | undefined,
    userId: string | undefined,
    address: PullRequestAddress | undefined,
    grant = 0,
    queryGrant = 0,
): boolean => queryKey !== undefined && grant === queryGrant && JSON.stringify([queryKey[1], queryKey[3]]) === JSON.stringify([userId, address]);

/** The key of one revision's files: the head commit and the base branch it was compared with, so a retarget reads again. */
export const filesQueryKey = (userId: string | undefined, address: PullRequestAddress | undefined, headSha: string, baseBranch: string, baseSha = "") => [
    DEVELOP_QUERY_ROOT,
    userId,
    "files",
    address,
    headSha,
    baseBranch,
    baseSha,
];

/** Codes a thrown read carries when the account may not read at all (not a host that is slow or down). */
const DENIAL_CODES: ReadonlyMap<string, "forbidden" | "signed_out"> = new Map([
    ["FORBIDDEN", "forbidden"],
    // The Neore session ended: not the host refusing, so the notice says to sign in again, not to check the host's permissions.
    ["UNAUTHORIZED", "signed_out"],
]);

export const codedDenial = (thrown: unknown): "forbidden" | "signed_out" | undefined => {
    const { code, data } = (typeof thrown === "object" && thrown !== null ? thrown : {}) as { code?: unknown; data?: { code?: unknown } };

    return DENIAL_CODES.get(typeof code === "string" ? code : "") ?? DENIAL_CODES.get(typeof data?.code === "string" ? data.code : "");
};

/**
 * Refusals that say the account cannot read this pull request's files, now or until it signs in again: nothing read earlier is still
 * the reviewer's to see, whichever page of the read they came on.
 */
const ACCESS_REFUSALS: ReadonlySet<string> = new Set(["forbidden", "needs_reconnect", "not_connected", "not_found"]);

/** Why a files read stopped: a page the host refused, or one that threw. */
type FilesFailure = "forbidden" | "host_error" | "needs_reconnect" | "not_connected" | "not_found" | "rate_limited" | "signed_out";

/** An unresolved denial of access to a pull request's files, with the key it was read under and whether the read stays paused until Try again. */
interface FilesDenial {
    failure: FilesFailure;
    key: string;
    owner: string;
    thrown: boolean;
}

const hasFailedPage = (data: { pages: ReadonlyArray<{ status: string }> }): boolean => data.pages.some((read) => read.status !== "ok");

/** Whether a read holds at least one page the host answered with files: a refusal alone is no list, not even an empty one. */
const hasListedPage = (data: { pages: ReadonlyArray<{ status: string }> } | undefined): boolean => data?.pages.some((read) => read.status === "ok") === true;

/**
 * The changed files and their patches. Keyed by the head commit the page is on and the base branch it is compared with, so a push or a retarget
 * reads the patches again and a patch cached for another revision is not served for this one. Each page records the head it was requested for (the host's
 * files read takes no revision and names none, so it is the head the page was on when the read started, which a push in between
 * can outdate), and `loadedHeadSha` is that head for the list on screen. While a newer head loads, the last list that finished
 * loading (or stopped on a failed page) stays (a swap to a loading state would unmount the comment being typed in a row).
 * `failure` is about the current head's own read only: what the list kept on screen once failed with never speaks for it.
 */
export const usePullRequestFiles = (address: PullRequestAddress | undefined, headSha: string, baseBranch: string, enabled: boolean, baseSha = "") => {
    const getFiles = useAction(api.source_control.functions.getPullRequestFiles);
    const queryClient = useQueryClient();
    const userId = useDevelopUser();
    const grant = useDevelopGrant(userId);
    const queryKey = filesQueryKey(userId, address, headSha, baseBranch, baseSha);
    const owner = sameAccountAndPullRequestKey(userId, address, grant);
    // Set when a read was answered with a denial, and kept until a read lists a page again: whatever was shown before the denial is
    // not stood in for the next read (Try again, a push, a retarget) either. It is kept beyond this tab too (the tab unmounts when the
    // reviewer leaves Files, and the composer above it stays): a reopened tab finds the denial still standing, whatever the retry before it got.
    const [denied, setDeniedState] = useState<FilesDenial | undefined>(() => {
        const earlier = deniedFiles.get(owner);

        // A reopened tab reads again (the denial no longer holds the read back), but nothing is shown or saved until a page is listed.
        return earlier === undefined ? undefined : { ...earlier, thrown: false };
    });
    const setDenied = (next: FilesDenial | undefined | ((current: FilesDenial | undefined) => FilesDenial | undefined)): void => {
        const value = typeof next === "function" ? next(denied) : next;

        if (value === undefined) {
            deniedFiles.delete(owner);
        } else {
            deniedFiles.set(value.owner, value);
        }

        setDeniedState(value);
    };
    // A denial another read of this pull request met (an earlier comparison's, or the commits') is no news to this state, but it is to
    // what the state retains: the patches kept for the comparison on screen go, and its own read is made again.
    const noted = useSyncExternalStore(subscribeFilesDenials, filesDenialsSeen, filesDenialsSeen);
    const [notedSeen, setNotedSeen] = useState(noted);

    if (notedSeen !== noted) {
        setNotedSeen(noted);

        const fresh = deniedFiles.get(owner);

        if (fresh !== undefined && denied?.owner !== owner) {
            setDeniedState({ ...fresh, thrown: false });
        }
    }

    const deniedHere = denied?.owner === owner;
    // A coded denial leaves the read with nothing a later read could mistake for a listing, and it is not asked again until Try again.
    const keyText = JSON.stringify(queryKey);
    const keyForRead = keyText;
    // The comparison the first page of the read in progress was read at, for the key it belongs to.
    // The first page of the read in progress, per key: a response of a read that was superseded (another head asked for since) lands under its own key, never over the current one's.
    const firstReads = useRef(new Map<string, { baseBranch: string; baseSha: string | undefined; headSha: string }>());
    const baselineOf = (): { baseBranch: string; baseSha: string | undefined; headSha: string } | undefined => {
        const read = firstReads.current.get(keyForRead);

        if (read !== undefined) {
            return read;
        }

        // A list loaded before this view mounted: its own first page is the comparison the next pages are held to.
        const cached = queryClient.getQueryData<{ pages: { baseBranch?: string; baseSha?: string; headSha?: string }[] }>(queryKey)?.pages[0];

        return cached?.baseBranch === undefined || cached.headSha === undefined
            ? undefined
            : { baseBranch: cached.baseBranch, baseSha: cached.baseSha, headSha: cached.headSha };
    };
    const awaitingRetry = deniedHere && denied.thrown && denied.key === keyText;
    // eslint-disable-next-line @tanstack/query/exhaustive-deps -- `queryKey` is the one key built above, and the function reads it for the cached first page
    const query = useInfiniteQuery({
        ...READ,
        meta: { ...READ.meta, grant },
        enabled: enabled && address !== undefined && userId !== undefined && !awaitingRetry,
        queryFn: async ({ pageParam }: { pageParam: number }) => {
            // A later page carries the comparison the first one was read at: the host checks it with one read after the page.
            const first = pageParam > 1 ? baselineOf() : undefined;
            // The grant this read starts under: a denial that arrives after it ended says nothing about the reads made since.
            const startedUnder = readGrantOf(userId);
            const grantEnded = () => readGrantOf(userId) !== startedUnder;
            const startedAs = sessionAccount.current;
            // The header on screen was read before the access went: a denial, thrown or returned, reads it again (whether or not this tab
            // is still open), so merging, editing and review submission wait for an answer instead of staying on over details this
            // account may no longer see.
            const page = await getFiles({
                ...(address as PullRequestAddress),
                ...(first?.baseSha !== undefined && { expected: { baseBranch: first.baseBranch, baseSha: first.baseSha, headSha: first.headSha } }),
                page: pageParam,
            }).catch((error: unknown) => {
                const thrown = codedDenial(error);

                if (thrown !== undefined && refusalIsForeign(startedAs, userId)) {
                    throw new Error("The files were refused under another account than the session's");
                }

                if (thrown !== undefined && !grantEnded() && refusalIsFor(startedAs, userId)) {
                    evictDeniedReads(queryClient, userId, address, keyText, thrown);
                }

                throw error;
            });

            // A refusal answered for another account is not cached as this account's denial: the observer would record it and evict for it.
            if (ACCESS_REFUSALS.has(page.status) && refusalIsForeign(startedAs, userId, page.readAs)) {
                throw new Error("The files were refused under another account than the session's");
            }

            if (ACCESS_REFUSALS.has(page.status) && !grantEnded() && refusalIsFor(startedAs, userId, page.readAs)) {
                evictDeniedReads(queryClient, userId, address, keyText, page.status as FilesFailure);
            }

            // Patches read under another account than the session's are nothing to cache under this account: the session the page holds
            // can be ahead of the bearer Lunora still sent, and a matching head and base do not say whose grant read the patch.
            if (page.status === "ok" && page.readAs !== undefined && userId !== undefined && page.readAs !== userId) {
                throw new Error("The files were read under another account than the session's");
            }

            // A page the host refused (it also answers a comparison that changed that way, on the first page too) means the header may be behind: read it again.
            // Not when the header on screen has since moved to another comparison than this read's: its answer is no news about the page
            // now shown, and the refresh would disable the review actions there for nothing.
            const obsolete = headerMovedOn(queryClient.getQueryData([DEVELOP_QUERY_ROOT, userId, "pull", address]), { baseBranch, baseSha, headSha });

            if (page.status === "host_error" && !obsolete && !grantEnded()) {
                void queryClient.invalidateQueries({ queryKey: [DEVELOP_QUERY_ROOT, userId, "pull", address] });
            }

            // The host says which comparison it read the page at (its head and base, checked around the read). Without that (an older
            // backend) the page is taken to be the comparison asked for. A page stamped with another comparison is not a current patch:
            // the header is read again, and the page is listed under the comparison it really is.
            const read = page.status === "ok" && page.comparison !== undefined ? page.comparison : undefined;
            // A page with no comparison is stamped with the one asked for, but with no base commit: it is not a verified patch.
            const stamped = { ...page, baseBranch: read?.baseBranch ?? baseBranch, baseSha: read?.baseSha, headSha: read?.headSha ?? headSha };

            if (
                read !== undefined &&
                (read.headSha !== headSha || read.baseBranch !== baseBranch || (baseSha !== "" && read.baseSha !== baseSha)) &&
                !obsolete &&
                !grantEnded()
            ) {
                void queryClient.invalidateQueries({ queryKey: [DEVELOP_QUERY_ROOT, userId, "pull", address] });
            }

            // A first page read at another comparison than the key names, landing after the view left: nothing observes the key to remove
            // that entry later, so it is not stored (the list the key held before stays).
            if (
                page.status === "ok" &&
                pageParam === 1 &&
                read !== undefined &&
                (read.headSha !== headSha || read.baseBranch !== baseBranch || (baseSha !== "" && read.baseSha !== baseSha)) &&
                (queryClient.getQueryCache().find({ exact: true, queryKey })?.getObserversCount() ?? 0) === 0
            ) {
                throw new ComparisonChangedError();
            }

            // Pages of different comparisons are never combined: a later page that is not the first page's comparison starts the read over.
            // The first page is the one of this read (not the cache's, which still holds the previous list while a refetch runs). Only a
            // successful page is held to this: a refusal names no comparison, and goes to the failure handling as it is.
            if (page.status === "ok") {
                const mine = { baseBranch: stamped.baseBranch, baseSha: stamped.baseSha, headSha: stamped.headSha };

                if (pageParam === 1) {
                    // Only the first page of a read sets the comparison its later pages are held to.
                    firstReads.current.set(keyForRead, mine);
                } else {
                    const baseline = baselineOf();

                    if (
                        baseline === undefined ||
                        baseline.headSha !== mine.headSha ||
                        baseline.baseBranch !== mine.baseBranch ||
                        baseline.baseSha !== mine.baseSha
                    ) {
                        throw new ComparisonChangedError();
                    }
                }
            }

            return stamped;
        },
        initialPageParam: 1,
        getNextPageParam: (last: Awaited<ReturnType<typeof getFiles>>) => (last.status === "ok" && last.hasMore ? last.page + 1 : undefined),
        placeholderData: (previousData, previousQuery) =>
            !deniedHere &&
            sameAccountAndPullRequest(previousQuery?.queryKey, userId, address, grant, previousQuery?.meta?.grant as number | undefined) &&
            hasListedPage(previousData)
                ? previousData
                : undefined,
        queryKey,
        staleTime: MINUTE_MS,
    });
    // The comparison a read's first page names is the baseline of that read only while it runs: once it settles, the list that was
    // committed (or the one that stays after a failed refetch) is what later pages are held to, not a first page that never got in.
    const reading = query.isFetching;
    const { dataUpdatedAt, errorUpdatedAt } = query;

    // A read that ends without a render in between (a quick failure) still moves one of the two times.
    useEffect(() => {
        if (!reading) {
            firstReads.current.delete(keyText);
        }
    }, [dataUpdatedAt, errorUpdatedAt, keyText, reading]);

    // A page the host reported at another comparison than the key names is cached under that key only for as long as the key is the
    // one in use: a list that is not the key's must not be served when the pull request comes back to it.
    useEffect(
        () => () => {
            const first = queryClient.getQueryData<{ pages: { baseBranch?: string; baseSha?: string; headSha?: string }[] }>(JSON.parse(keyText) as unknown[])
                ?.pages[0];

            if (
                first?.headSha !== undefined &&
                (first.headSha !== headSha || first.baseBranch !== baseBranch || (baseSha !== "" && first.baseSha !== baseSha))
            ) {
                queryClient.removeQueries({ exact: true, queryKey: JSON.parse(keyText) as unknown[] });
            }
        },
        [baseBranch, baseSha, headSha, keyText, queryClient],
    );

    // A list the host reported at another comparison than the key names is asked for once more when the read settles: if the pull request
    // went back to the key's comparison by then (the header never moved), the next answer is the key's own. Once only per key, so a pull
    // request that stays at the other one is left to the header refresh, which moves the key. The mark ends when the list is the key's
    // own again, so a later refresh that comes back at another comparison is asked for once more too.
    const retriedMismatch = useRef(new Set<string>());
    const firstLoaded = query.data?.pages[0];
    const mismatched =
        !query.isFetching &&
        !query.isError &&
        !query.hasNextPage &&
        !query.isPlaceholderData &&
        firstLoaded !== undefined &&
        query.data?.pages.every((read) => read.status === "ok") === true &&
        "headSha" in firstLoaded &&
        (firstLoaded.headSha !== headSha || firstLoaded.baseBranch !== baseBranch || (baseSha !== "" && firstLoaded.baseSha !== baseSha));
    const { refetch } = query;

    useEffect(() => {
        if (!mismatched || retriedMismatch.current.has(keyText)) {
            return;
        }

        retriedMismatch.current.add(keyText);
        void refetch();
    }, [keyText, mismatched, refetch]);

    const settledOnKey =
        !query.isFetching &&
        !query.isError &&
        !query.isPlaceholderData &&
        firstLoaded !== undefined &&
        !mismatched &&
        query.data?.pages.every((read) => read.status === "ok") === true;

    useEffect(() => {
        if (settledOnKey) {
            retriedMismatch.current.delete(keyText);
        }
    }, [keyText, query.dataUpdatedAt, settledOnKey]);

    // Asked for once and still at another comparison than the key names: the list is left as it is, and Try again reads it from page one.
    const stuckOnOther = mismatched && retriedMismatch.current.has(keyText);

    const comparisonChanged = query.isError && query.error instanceof ComparisonChangedError;

    useEffect(() => {
        if (comparisonChanged) {
            // Start over at the first page, at the comparison the host is at now.
            void queryClient.resetQueries({ queryKey: JSON.parse(keyText) as unknown[] });
        }
    }, [comparisonChanged, keyText, queryClient]);

    const [settled, setSettled] = useState<{ data: typeof query.data; owner: string } | undefined>();
    const finished = query.data !== undefined && !query.isPlaceholderData && !query.hasNextPage && !query.isFetchingNextPage;
    // A page that threw leaves the list unfinished, yet the pages the current head did load are the ones to show beside the retry
    // notice, and they stay while the retry runs: the earlier head's list stays only while the current one has loaded nothing,
    // or is still loading without a failure.
    const failedWithPages = query.isError && query.data !== undefined && !query.isPlaceholderData;
    // The host can also answer the current head's first page with a refusal (rate limited, say) instead of throwing. That is no list
    // to show, so the earlier head's list, with the comment being typed in it, stays and the refusal is reported beside it.
    const refusals = query.isPlaceholderData
        ? []
        : (query.data?.pages.flatMap((read) => (read.status === "ok" || (read.readAs !== undefined && read.readAs !== userId) ? [] : [read.status])) ?? []);
    const [refusal] = refusals;
    const deniedStatus = refusals.find((status) => ACCESS_REFUSALS.has(status));
    const refusedFirstPage = refusal !== undefined && query.data?.pages.every((read) => read.status !== "ok") === true;
    // A refusal that says the account may not read the files is no passing failure, on whichever page it comes and whether or not an
    // earlier page was listed: every patch, the ones kept and the ones this read got, is dropped, and neither the notice nor a retry
    // brings them back.
    const thrownKind = query.isError ? codedDenial(query.error) : undefined;
    const thrownDenial = thrownKind !== undefined;
    const accessDenied = thrownDenial || deniedStatus !== undefined;
    const blocked = accessDenied || deniedHere;
    const holdsEarlier = refusedFirstPage && !accessDenied && settled?.owner === owner && hasListedPage(settled.data);
    const shown = (finished || failedWithPages) && !holdsEarlier;

    // What was read for this pull request under any revision is no longer to be shown, nor to stand in for a later read (a retarget back
    // to a comparison read earlier): only the read that was just denied stays, to carry the notice.
    useEffect(() => {
        if (accessDenied) {
            queryClient.removeQueries({
                predicate: (cached) => JSON.stringify(cached.queryKey) !== keyText,
                queryKey: [DEVELOP_QUERY_ROOT, userId, "files", address],
            });
        }

        if (thrownDenial) {
            // The pages this read got before the denial go too: a later read of this revision that fails some other way (a remount, a
            // refetch) must not leave them on screen as if they were current.
            queryClient.removeQueries({ exact: true, queryKey: JSON.parse(keyText) as unknown[] });
        }
    }, [accessDenied, address, keyText, queryClient, thrownDenial, userId]);

    const denialNow = thrownKind ?? (deniedStatus as FilesFailure | undefined);

    // Each denial is recorded as it comes, not only the first: a retry that is refused another way is paused again, and a later reset
    // falls back to the latest denial's notice, not the one before it.
    if (accessDenied && (!deniedHere || denied.failure !== denialNow || denied.thrown !== thrownDenial || denied.key !== keyText)) {
        setDenied({ failure: denialNow as FilesFailure, key: keyText, owner, thrown: thrownDenial });
    } else if (!accessDenied && deniedHere && !query.isPlaceholderData && hasListedPage(query.data)) {
        setDenied(undefined);
    }

    if (blocked && settled !== undefined) {
        setSettled(undefined);
    } else if (!blocked && shown && hasListedPage(query.data) && settled?.data !== query.data) {
        // Only a list with a page the host answered is kept: a read that was only refused would stand in for the next head as an empty list.
        setSettled({ owner, data: query.data });
    }

    // The data kept on screen is only ever the same account's and the same pull request's: a switch of account never shows the old one's patches.
    const kept = settled?.owner === owner && !blocked ? settled.data : undefined;
    // A denied account is shown no page at all, not even the ones this head's own read got before the denial.
    const listed = shown || kept === undefined ? query.data : kept;
    const data = accessDenied ? undefined : listed;

    // Read from the current head's query alone, never from the pages kept on screen: those can be an earlier head's, with a
    // failure of their own, while this head's read failed another way (or not at all) and is the one a retry asks again.
    const thrownFailure = query.isError ? ("host_error" as const) : undefined;
    const keptDenial = deniedHere && denied.key === keyText ? denied.failure : undefined;
    // The notice kept from the denial gives way to whatever the latest read answered (a rate limit, an ordinary failure).
    const failure = thrownKind ?? deniedStatus ?? refusal ?? thrownFailure ?? keptDenial;

    // Whether Try again starts the list over (the list on screen is replaced by a placeholder, and the button with it) instead of asking for
    // the page that failed (the list and the button stay). A throw with every loaded page ok that did not come from asking for a next page is
    // a refresh of the whole list that failed: appending a next page to the old list would keep it, so it is read again from page one. A later
    // page that failed while the first one was read at another comparison than the key names (the host has since gone back to the key's, so it
    // refuses the comparison page two is held to) is read again from page one too: resending that comparison would be refused again.
    const firstPage = query.data?.pages[0];
    const firstReadElsewhere =
        firstPage !== undefined &&
        firstPage.status === "ok" &&
        "headSha" in firstPage &&
        (firstPage.headSha !== headSha || firstPage.baseBranch !== baseBranch || (baseSha !== "" && firstPage.baseSha !== baseSha));
    const restartsList =
        blocked ||
        stuckOnOther ||
        (query.isError && !query.isFetchNextPageError && query.data !== undefined && !query.isPlaceholderData && !hasFailedPage(query.data)) ||
        (firstReadElsewhere && (query.isError || (query.data !== undefined && hasFailedPage(query.data))) && !query.isPlaceholderData);

    return {
        ...query,
        data,
        retryRestarts: restartsList,
        // A denied read that is not asked again shows its notice, not a loading state.
        isPending: awaitingRetry ? false : query.isPending,
        /** Whether a denial of access to these files is unresolved: it holds through later notices, until a read lists a page again. */
        denied: blocked,
        /** Why the current head's read stopped, whichever list is on screen: a page the host refused, or one that threw. */
        failure,
        /** Whether the list is at another comparison than the key names, and the read that was asked for again once did not change that. */
        stuckOnOther,
        loadedBaseBranch: data?.pages[0]?.baseBranch ?? baseBranch,
        loadedBaseSha: data?.pages[0]?.baseSha,
        loadedHeadSha: data?.pages[0]?.headSha ?? headSha,

        /**
         * Asks the host again for the page that failed (and lets the ones after it load), not for the pages already read. After a denial
         * it starts over at the first page: no page read before the denial is trusted.
         */
        retry: async () => {
            if (restartsList) {
                if (blocked) {
                    // The read may be asked again, but nothing shown before the denial stands in for it until a page is listed.
                    setDenied((current) => (current === undefined ? current : { ...current, thrown: false }));
                }

                // The mark of a list stuck at another comparison stays: the read asked for again by hand is not followed by one asked for
                // by itself, and it ends when the list is the key's own.
                await queryClient.resetQueries({ queryKey });

                return;
            }

            await retryFailedPage(queryClient, queryKey, query.fetchNextPage);
        },
    };
};

export const usePullRequestChecks = (address: PullRequestAddress | undefined, headSha: string | undefined, enabled: boolean) => {
    const client = useLunora();
    const userId = useDevelopUser();
    const options = createLunoraActionQueryOptions(client, api.source_control.functions.getPullRequestChecks, {
        ...(address as PullRequestAddress),
        headSha: headSha as string,
    });

    return useQuery({
        ...READ,
        ...options,
        enabled: enabled && address !== undefined && headSha !== undefined && userId !== undefined,
        queryKey: [DEVELOP_QUERY_ROOT, userId, "checks", address, headSha],
        staleTime: MINUTE_MS,
    });
};

/**
 * How far a pull request's head commit is behind its base branch, from the host comparing the two. Keyed by the base branch
 * and the head commit (and the base commit, where the caller has it), so a push, a retarget or a base that moved on reads again
 * instead of answering from another revision's cache.
 */
export const useBranchComparison = (
    address: PullRequestAddress | undefined,
    revision: { baseBranch: string; baseSha?: string; headSha: string } | undefined,
) => {
    const client = useLunora();
    const userId = useDevelopUser();
    const options = createLunoraActionQueryOptions(client, api.source_control.functions.getBranchComparison, {
        ...(address as PullRequestAddress),
        baseBranch: revision?.baseBranch as string,
        headSha: revision?.headSha as string,
    });

    return useQuery({
        ...READ,
        ...options,
        enabled: address !== undefined && revision !== undefined && userId !== undefined,
        queryKey: [DEVELOP_QUERY_ROOT, userId, "compare", address, revision?.baseBranch, revision?.headSha, revision?.baseSha],
        staleTime: MINUTE_MS,
    });
};

/** When each status read first answered "unknown" in a row; a known answer ends the row, so a later push starts a new one. */
const mergeUnknownSince = new WeakMap<object, number>();

/**
 * What stands between one linked pull request and its merge (failing checks, a conflict, requested changes), for the
 * chat header. Keyed by account and pull request, so every thread linked to it shares one read; a few minutes stale,
 * never live and never on focus, so showing a thread does not cost a host call per render. While the host still works
 * out whether it merges cleanly, it is read again shortly, a few times, so a conflict found then shows up.
 */
export const usePullRequestStatus = (address: PullRequestAddress | undefined, viewingThreadId?: string, read = true) => {
    const client = useLunora();
    const userId = useDevelopUser();
    // The chat whose header asks: the server stamps that chat's own link as read, and only a chat's header passes it.
    const args = address === undefined ? undefined : { ...address, ...(viewingThreadId !== undefined && { threadId: viewingThreadId }) };
    const options = createLunoraActionQueryOptions(client, api.source_control.pr_status.getPullRequestStatus, args as PullRequestAddress);

    // As in `useDevelopHost`: a chat that shows a linked pull request's status without opening Develop holds private check names and
    // reviewers, so a grant another tab ends purges this client's status read and the mounted query shows the empty entry, not the result.
    useWatchedClient(useQueryClient());
    useDevelopGrant(userId);

    return useQuery({
        ...READ,
        ...options,
        // A link this view does not read keeps whatever status it already has, and asks the host for nothing.
        enabled: address !== undefined && userId !== undefined && read,
        queryKey: [DEVELOP_QUERY_ROOT, userId, "status", address, viewingThreadId],
        refetchInterval: (query) => {
            const { delay, since } = nextMergeReread(query.state.data, mergeUnknownSince.get(query), Date.now(), query.state.status === "error");

            if (since === undefined) {
                mergeUnknownSince.delete(query);
            } else {
                mergeUnknownSince.set(query, since);
            }

            return delay;
        },
        staleTime: 5 * MINUTE_MS,
    });
};

/**
 * The threads working on one pull request: the one started from here and the ones a coding agent opened it from. Our
 * own rows, not the host's, so this one is live — a run that opens a pull request shows up while the page is open.
 */
export const usePullRequestThreads = (address: PullRequestAddress | undefined) => {
    const crpc = useCRPC();

    return useQuery(crpc.source_control.pr_threads.listForPullRequest.queryOptions(address ?? skipToken));
};

/** Work on this PR: opens a thread with the pull request attached, or names the thread already working on it. */
export const useStartWorkOnPullRequest = (address: PullRequestAddress) => {
    const queryClient = useQueryClient();
    const userId = useDevelopUser();
    const start = useAction(api.source_control.pr_threads.startWorkOnPullRequest);

    return useMutation({
        // `expected` is the comparison the person confirmed the branches against: the backend holds a start that waited (offline) to it, and to
        // `confirmedBy`, the account that confirmed it. `stillUnder` asks whether the session still holds that account and grant: it is checked at
        // dispatch and not sent.
        mutationFn: async ({
            stillUnder,
            ...input
        }: {
            confirmedBy: string;
            expected: { baseBranch: string; baseSha: string; headSha: string };
            headBranch: string;
            stillUnder: () => boolean;
        }) => {
            // The mutation may have waited (paused offline) since the click: when the session has moved to another account or its grant ended, nothing is sent.
            if (!stillUnder()) {
                throw new Error("The session changed since this was confirmed");
            }

            return await start({ ...address, ...input });
        },
        // A refusal means the pull request moved on: the header is read again, so a retry names the comparison the host has now.
        onError: async () => await queryClient.invalidateQueries({ queryKey: [DEVELOP_QUERY_ROOT, userId, "pull", address] }),
    });
};

/** Every pull request a thread is linked to, for the thread's own header. Live: a link made elsewhere shows up here too. */
export const useThreadPullRequests = (threadId: string | undefined) => {
    const crpc = useCRPC();

    return useQuery(crpc.source_control.pr_thread_attach.listForThread.queryOptions(threadId === undefined ? skipToken : { threadId }));
};

/** Attaches existing pull requests to a thread by hand. The host reads each one first; a refusal is reported per pull request. */
export const useAttachPullRequests = () => useAction(api.source_control.pr_thread_attach.attachPullRequests);

/** Threads one count read asks for: the backend's own cap. The rows past it show no badge. */
const MAX_COUNT_THREADS = 200;

export interface LinkedPullRequestCount {
    count: number;
    /** Those that can still change, as far as is known. */
    open: number;
}

/**
 * How many pull requests each of the given threads is linked to, and how many of them are still open, read ONCE for a
 * whole list (the sidebar), not per row. The first 200 in list order are kept, then sorted so the query keeps one identity
 * while the list only reorders, and nothing is asked until the page has painted, so the sidebar does not add to the queries
 * the first paint waits for.
 */
export const usePullRequestCounts = (threadIds: ReadonlyArray<string>, ready: boolean): ReadonlyMap<string, LinkedPullRequestCount> => {
    const crpc = useCRPC();
    const sorted = useMemo(() => [...new Set(threadIds)].slice(0, MAX_COUNT_THREADS).toSorted((left, right) => left.localeCompare(right)), [threadIds]);
    const { data } = useQuery({
        ...crpc.source_control.pr_thread_attach.countsForThreads.queryOptions(ready && sorted.length > 0 ? { threadIds: sorted } : skipToken),
        // The visible set changes as groups open and threads come and go: the last counts stay until the new ones arrive.
        placeholderData: keepPreviousData,
    });

    return useMemo(() => new Map((data ?? []).map(({ count, open, threadId }) => [threadId, { count, open }])), [data]);
};
