// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { createElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

const { getFiles, session } = vi.hoisted(() => {
    return { getFiles: vi.fn(), session: { id: "user" } };
});

vi.mock("@neore/backend/api", () => {
    return {
        api: {
            source_control: {
                functions: { getInbox: "getInbox", getPullRequestCommits: "getPullRequestCommits", getPullRequestFiles: "getPullRequestFiles" },
                pr_status: { getPullRequestStatus: "getPullRequestStatus" },
            },
        },
    };
});
vi.mock("@/features/auth/hooks/use-auth-session", () => {
    return {
        useAuthSession: () => {
            return { data: { user: { id: session.id } } };
        },
    };
});
vi.mock("@/lib/lunora/crpc", () => {
    return { createLunoraActionQueryOptions: vi.fn(), useAction: () => getFiles, useCRPC: vi.fn(), useLunora: vi.fn() };
});

const {
    endDevelopGrant,
    pullDenialOf: deniedPullOf,
    useDevelopGrant: useGrantOf,
    useInbox,
    usePullRequestCommits,
    usePullRequestFiles,
    usePullRequestStatus,
} = await import("./use-develop");

const address = { number: 7, repository: "octo/hello" };

const deferred = <Value,>() => {
    let finish: (value: Value) => void = () => {};
    let fail: (reason: unknown) => void = () => {};
    // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- the web lib target has no Promise.withResolvers
    const promise = new Promise<Value>((resolve, reject) => {
        finish = resolve;
        fail = reject;
    });

    return { promise, reject: fail, resolve: finish };
};

const page = (path: string) => {
    return { files: [{ path }], hasMore: false, page: 1, status: "ok" };
};

describe("usePullRequestFiles", () => {
    // A denial is remembered beyond a view: one test's must not stand for the next one's.
    afterEach(() => {
        endDevelopGrant();
    });

    it("reads the files again when the head changes, keeps the old list until they are in, then lists the new head's files", async () => {
        const first = deferred<ReturnType<typeof page>>();
        const second = deferred<ReturnType<typeof page>>();

        getFiles.mockReset();
        getFiles.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);

        const client = new QueryClient();
        const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children);
        const { rerender, result } = renderHook(({ headSha }: { headSha: string }) => usePullRequestFiles(address, headSha, "main", true), {
            initialProps: { headSha: "a".repeat(40) },
            wrapper,
        });

        await act(async () => {
            first.resolve(page("old.ts"));
        });

        expect(result.current.loadedHeadSha).toBe("a".repeat(40));

        // Same head: the cached read answers, nothing is fetched again.
        rerender({ headSha: "a".repeat(40) });

        expect(getFiles).toHaveBeenCalledTimes(1);

        // A push landed: the files are read again, and the list of the old head stays until the new one is in.
        rerender({ headSha: "b".repeat(40) });

        expect(getFiles).toHaveBeenCalledTimes(2);
        expect(result.current.loadedHeadSha).toBe("a".repeat(40));
        expect(result.current.data?.pages[0]).toMatchObject({ files: [{ path: "old.ts" }] });

        await act(async () => {
            second.resolve(page("new.ts"));
        });

        expect(result.current.loadedHeadSha).toBe("b".repeat(40));
        expect(result.current.data?.pages[0]).toMatchObject({ files: [{ path: "new.ts" }] });
    });

    it("keeps the earlier head's list, and reports the failure, when the new head's first page is answered as rate limited", async () => {
        getFiles.mockReset();
        getFiles.mockResolvedValueOnce(page("old.ts")).mockResolvedValueOnce({ status: "rate_limited" });

        const client = new QueryClient();
        const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children);
        const { rerender, result } = renderHook(({ headSha }: { headSha: string }) => usePullRequestFiles(address, headSha, "main", true), {
            initialProps: { headSha: "a".repeat(40) },
            wrapper,
        });

        await waitFor(() => expect(result.current.data?.pages[0]).toMatchObject({ files: [{ path: "old.ts" }] }));
        rerender({ headSha: "b".repeat(40) });
        await waitFor(() => expect(getFiles).toHaveBeenCalledTimes(2));
        await waitFor(() => expect(result.current.isFetching).toBe(false));

        // The list a reviewer is commenting in is not swapped for the notice; the failure is reported beside it.
        expect(result.current.data?.pages[0]).toMatchObject({ files: [{ path: "old.ts" }] });
        expect(result.current.loadedHeadSha).toBe("a".repeat(40));
        expect(result.current.failure).toBe("rate_limited");
    });

    it("lists the pages the current head loaded when a later page fails, not the earlier head's list", async () => {
        getFiles.mockReset();
        getFiles
            .mockResolvedValueOnce(page("old.ts"))
            .mockResolvedValueOnce({ ...page("new.ts"), hasMore: true })
            .mockRejectedValueOnce(new Error("page 2 failed"));

        const client = new QueryClient();
        const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children);
        const { rerender, result } = renderHook(({ headSha }: { headSha: string }) => usePullRequestFiles(address, headSha, "main", true), {
            initialProps: { headSha: "a".repeat(40) },
            wrapper,
        });

        await waitFor(() => expect(result.current.data?.pages[0]).toMatchObject({ files: [{ path: "old.ts" }] }));
        rerender({ headSha: "b".repeat(40) });
        await waitFor(() => expect(getFiles).toHaveBeenCalledTimes(2));
        await waitFor(() => expect(result.current.isFetching).toBe(false));

        // The new head's first page is in but its list is not finished: the earlier list still stands.
        expect(result.current.data?.pages[0]).toMatchObject({ files: [{ path: "old.ts" }] });

        await act(async () => {
            await result.current.fetchNextPage();
        });

        await waitFor(() => expect(result.current.isError).toBe(true));
        expect(result.current.loadedHeadSha).toBe("b".repeat(40));
        expect(result.current.data?.pages).toHaveLength(1);
        expect(result.current.data?.pages[0]).toMatchObject({ files: [{ path: "new.ts" }] });
    });

    /** Head A's list is settled with a refused second page, so what it retains carries a failure of its own. */
    const settleHeadAWithRefusedSecondPage = async () => {
        getFiles.mockReset();
        getFiles.mockResolvedValueOnce({ ...page("old.ts"), hasMore: true }).mockResolvedValueOnce({ status: "rate_limited" });

        const client = new QueryClient();
        const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children);
        const view = renderHook(({ headSha }: { headSha: string }) => usePullRequestFiles(address, headSha, "main", true), {
            initialProps: { headSha: "a".repeat(40) },
            wrapper,
        });

        await waitFor(() => expect(view.result.current.hasNextPage).toBe(true));
        await act(async () => {
            await view.result.current.fetchNextPage();
        });
        await waitFor(() => expect(view.result.current.failure).toBe("rate_limited"));

        return view;
    };

    it("reports the new head's own refusal, not the rate limit of a page the earlier head's list retains, and shows no earlier page", async () => {
        const { rerender, result } = await settleHeadAWithRefusedSecondPage();

        getFiles.mockResolvedValueOnce({ status: "needs_reconnect" });
        rerender({ headSha: "b".repeat(40) });
        await waitFor(() => expect(result.current.failure).toBe("needs_reconnect"));

        // Access is gone: the earlier head's pages are not shown beside the notice.
        expect(result.current.data).toBeUndefined();
    });

    it("reports a thrown first page of the new head as a host failure, not the earlier head's refusal", async () => {
        const { rerender, result } = await settleHeadAWithRefusedSecondPage();

        getFiles.mockRejectedValueOnce(new Error("offline"));
        rerender({ headSha: "b".repeat(40) });
        await waitFor(() => expect(result.current.failure).toBe("host_error"));

        expect(result.current.data?.pages).toHaveLength(2);
    });

    it("does not let a failed page of the earlier head's list stop the new head from loading its next page", async () => {
        const { rerender, result } = await settleHeadAWithRefusedSecondPage();

        getFiles.mockResolvedValueOnce({ ...page("new.ts"), hasMore: true }).mockResolvedValueOnce({ ...page("newer.ts"), page: 2 });
        rerender({ headSha: "b".repeat(40) });
        await waitFor(() => expect(getFiles).toHaveBeenCalledTimes(3));
        await waitFor(() => expect(result.current.hasNextPage).toBe(true));

        expect(result.current.failure).toBeUndefined();

        await act(async () => {
            await result.current.fetchNextPage();
        });

        expect(getFiles).toHaveBeenLastCalledWith({ ...address, page: 2 });
        await waitFor(() => expect(result.current.loadedHeadSha).toBe("b".repeat(40)));
    });

    const mountOnHeadA = (client: QueryClient) => {
        const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children);

        return renderHook(({ baseBranch, headSha }: { baseBranch: string; headSha: string }) => usePullRequestFiles(address, headSha, baseBranch, true), {
            initialProps: { baseBranch: "main", headSha: "a".repeat(40) },
            wrapper,
        });
    };

    it("stops showing the list kept on screen at once when the connection is ended, while the replacement read is pending", async () => {
        getFiles.mockReset();
        getFiles.mockResolvedValueOnce(page("old.ts")).mockImplementationOnce(async () => await new Promise(() => {}));

        const client = new QueryClient();
        const { rerender, result } = mountOnHeadA(client);

        await waitFor(() => expect(result.current.data?.pages[0]).toMatchObject({ files: [{ path: "old.ts" }] }));
        rerender({ baseBranch: "main", headSha: "b".repeat(40) });

        expect(result.current.data?.pages[0]).toMatchObject({ files: [{ path: "old.ts" }] });

        // What disconnecting a connector does: end the grant, then purge the cache.
        act(() => {
            endDevelopGrant();
            client.removeQueries({ queryKey: ["develop"] });
        });

        expect(result.current.data).toBeUndefined();
    });

    it("drops the earlier list and reports no access when the new head's read is rejected with a coded FORBIDDEN", async () => {
        getFiles.mockReset();
        getFiles.mockResolvedValueOnce(page("old.ts")).mockRejectedValueOnce(Object.assign(new Error("forbidden"), { code: "FORBIDDEN" }));

        const { rerender, result } = mountOnHeadA(new QueryClient());

        await waitFor(() => expect(result.current.data?.pages[0]).toMatchObject({ files: [{ path: "old.ts" }] }));
        rerender({ baseBranch: "main", headSha: "b".repeat(40) });
        await waitFor(() => expect(result.current.failure).toBe("forbidden"));

        expect(result.current.data).toBeUndefined();
    });

    it("hides the header, the patches and the commits when a page is denied after a header read authorised before the revocation entered the cache", async () => {
        const late = deferred<ReturnType<typeof page>>();

        getFiles.mockReset();
        getFiles.mockResolvedValueOnce(page("old.ts")).mockReturnValueOnce(late.promise);

        const client = new QueryClient();
        const headerKey = ["develop", "user", "pull", address];
        const commitsKey = ["develop", "user", "commits", address, "c".repeat(40), "main", "s"];
        const otherFilesKey = ["develop", "user", "files", address, "d".repeat(40), "main", "s"];

        client.setQueryData(headerKey, { detail: { headSha: "a".repeat(40) }, status: "ok" });
        client.setQueryData(commitsKey, { pageParams: [1], pages: [{ commits: [{ sha: "c1" }], page: 1, status: "ok" }] });
        client.setQueryData(otherFilesKey, { pageParams: [1], pages: [{ files: [{ path: "secret.ts" }], page: 1, status: "ok" }] });

        const { rerender, result } = mountOnHeadA(client);

        await waitFor(() => expect(result.current.data?.pages[0]).toMatchObject({ files: [{ path: "old.ts" }] }));
        // The next head's read starts, and is slow.
        rerender({ baseBranch: "main", headSha: "b".repeat(40) });
        await waitFor(() => expect(getFiles).toHaveBeenCalledTimes(2));

        // A header read answered before the access was revoked enters the cache while the page request is out: its update count is higher.
        act(() => {
            client.setQueryData(headerKey, { detail: { headSha: "b".repeat(40) }, status: "ok" });
        });

        await act(async () => {
            late.reject(Object.assign(new Error("forbidden"), { code: "FORBIDDEN" }));
            await late.promise.catch(() => {});
        });

        // The count says when a response entered the cache, not that the host authorised it after the denial: everything protected goes.
        expect(client.getQueryData(headerKey)).toEqual({ status: "forbidden" });
        expect(client.getQueryData(commitsKey)).toBeUndefined();
        expect(client.getQueryData(otherFilesKey)).toBeUndefined();
    });

    const denial = () => Object.assign(new Error("forbidden"), { code: "FORBIDDEN" });

    it("does not bring the earlier list back while Try again reads after a coded FORBIDDEN", async () => {
        getFiles.mockReset();
        getFiles
            .mockResolvedValueOnce(page("old.ts"))
            .mockRejectedValueOnce(denial())
            .mockImplementationOnce(async () => await new Promise(() => {}));

        const { rerender, result } = mountOnHeadA(new QueryClient());

        await waitFor(() => expect(result.current.data?.pages[0]).toMatchObject({ files: [{ path: "old.ts" }] }));
        rerender({ baseBranch: "main", headSha: "b".repeat(40) });
        await waitFor(() => expect(result.current.failure).toBe("forbidden"));

        act(() => {
            void result.current.retry();
        });
        await waitFor(() => expect(getFiles).toHaveBeenCalledTimes(3));

        expect(result.current.data).toBeUndefined();
    });

    it("does not stand the earlier list in for the next head's read after a coded FORBIDDEN", async () => {
        getFiles.mockReset();
        getFiles
            .mockResolvedValueOnce(page("old.ts"))
            .mockRejectedValueOnce(denial())
            .mockImplementationOnce(async () => await new Promise(() => {}));

        const { rerender, result } = mountOnHeadA(new QueryClient());

        await waitFor(() => expect(result.current.data?.pages[0]).toMatchObject({ files: [{ path: "old.ts" }] }));
        rerender({ baseBranch: "main", headSha: "b".repeat(40) });
        await waitFor(() => expect(result.current.failure).toBe("forbidden"));
        rerender({ baseBranch: "main", headSha: "c".repeat(40) });
        await waitFor(() => expect(getFiles).toHaveBeenCalledTimes(3));

        expect(result.current.data).toBeUndefined();
    });

    it("reads again from page one, not the next page, when Try again follows a refresh of a partly loaded list that threw", async () => {
        getFiles.mockReset();
        getFiles
            .mockResolvedValueOnce({ ...page("first.ts"), hasMore: true })
            .mockRejectedValueOnce(new Error("refresh failed"))
            .mockResolvedValueOnce(page("fresh.ts"));

        const { result } = mountOnHeadA(new QueryClient());

        await waitFor(() => expect(result.current.data?.pages[0]).toMatchObject({ files: [{ path: "first.ts" }] }));
        expect(result.current.hasNextPage).toBe(true);

        await act(async () => {
            await result.current.refetch();
        });
        await waitFor(() => expect(result.current.isError).toBe(true));

        await act(async () => {
            await result.current.retry();
        });
        await waitFor(() => expect(result.current.data?.pages[0]).toMatchObject({ files: [{ path: "fresh.ts" }] }));

        expect(getFiles).toHaveBeenCalledTimes(3);
        expect(getFiles.mock.calls[2]?.[0]).toMatchObject({ page: 1 });
        expect(result.current.data?.pages).toHaveLength(1);
    });

    it("keeps the earlier list when the new head's read throws something that is not a denial", async () => {
        getFiles.mockReset();
        getFiles.mockResolvedValueOnce(page("old.ts")).mockRejectedValueOnce(Object.assign(new Error("slow"), { code: "INTERNAL_SERVER_ERROR" }));

        const { rerender, result } = mountOnHeadA(new QueryClient());

        await waitFor(() => expect(result.current.data?.pages[0]).toMatchObject({ files: [{ path: "old.ts" }] }));
        rerender({ baseBranch: "main", headSha: "b".repeat(40) });
        await waitFor(() => expect(result.current.failure).toBe("host_error"));

        expect(result.current.data?.pages[0]).toMatchObject({ files: [{ path: "old.ts" }] });
    });

    it("reads again when only the base branch changes, and keeps the earlier comparison's list, named by its base, while it loads", async () => {
        getFiles.mockReset();
        getFiles.mockResolvedValueOnce(page("old.ts")).mockImplementationOnce(async () => await new Promise(() => {}));

        const { rerender, result } = mountOnHeadA(new QueryClient());

        await waitFor(() => expect(result.current.loadedBaseBranch).toBe("main"));
        await waitFor(() => expect(result.current.isFetching).toBe(false));
        rerender({ baseBranch: "release", headSha: "a".repeat(40) });

        expect(getFiles).toHaveBeenCalledTimes(2);
        expect(result.current.loadedHeadSha).toBe("a".repeat(40));
        expect(result.current.loadedBaseBranch).toBe("main");
    });

    it("reads the list again from page one on Try again when the refresh of a completed, mismatched list threw", async () => {
        getFiles.mockReset();
        getFiles
            .mockResolvedValueOnce({ ...page("other.ts"), comparison: { baseBranch: "main", baseSha: "s", headSha: "z".repeat(40) } })
            .mockRejectedValueOnce(new Error("host down"))
            .mockResolvedValueOnce({ ...page("own.ts"), comparison: { baseBranch: "main", baseSha: "s", headSha: "a".repeat(40) } });

        const { result } = mountOnHeadA(new QueryClient());

        await waitFor(() => expect(getFiles).toHaveBeenCalledTimes(2));
        await waitFor(() => expect(result.current.failure).toBe("host_error"));

        act(() => {
            void result.current.retry();
        });
        await waitFor(() => expect(getFiles).toHaveBeenCalledTimes(3));

        expect(getFiles).toHaveBeenLastCalledWith({ ...address, page: 1 });
    });

    it("hides every page, and restarts at page one on Try again, when a later page is refused as forbidden after an earlier one was listed", async () => {
        getFiles.mockReset();
        getFiles
            .mockResolvedValueOnce({ ...page("old.ts"), hasMore: true })
            .mockResolvedValueOnce({ status: "forbidden" })
            .mockImplementationOnce(async () => await new Promise(() => {}));

        const { result } = mountOnHeadA(new QueryClient());

        await waitFor(() => expect(result.current.hasNextPage).toBe(true));
        await act(async () => {
            await result.current.fetchNextPage();
        });
        await waitFor(() => expect(result.current.failure).toBe("forbidden"));

        expect(result.current.data).toBeUndefined();

        act(() => {
            void result.current.retry();
        });
        await waitFor(() => expect(getFiles).toHaveBeenCalledTimes(3));

        expect(getFiles).toHaveBeenLastCalledWith({ ...address, page: 1 });
        expect(result.current.data).toBeUndefined();
    });

    it("hides the earlier head's pages when the replacement read is answered as needing a new sign-in, though no page of it succeeded before", async () => {
        getFiles.mockReset();
        getFiles.mockResolvedValueOnce(page("old.ts")).mockResolvedValueOnce({ status: "needs_reconnect" });

        const { rerender, result } = mountOnHeadA(new QueryClient());

        await waitFor(() => expect(result.current.data?.pages[0]).toMatchObject({ files: [{ path: "old.ts" }] }));
        rerender({ baseBranch: "main", headSha: "b".repeat(40) });
        await waitFor(() => expect(result.current.failure).toBe("needs_reconnect"));

        expect(result.current.data).toBeUndefined();
    });

    it("does not bring a cached comparison's patches back when the pull request is retargeted back to it after a denial", async () => {
        getFiles.mockReset();
        getFiles
            .mockResolvedValueOnce(page("old.ts"))
            .mockResolvedValueOnce({ status: "forbidden" })
            // The read after the retarget back never answers.
            .mockImplementationOnce(async () => await new Promise(() => {}));

        const { rerender, result } = mountOnHeadA(new QueryClient());

        await waitFor(() => expect(result.current.data?.pages[0]).toMatchObject({ files: [{ path: "old.ts" }] }));
        rerender({ baseBranch: "release", headSha: "a".repeat(40) });
        await waitFor(() => expect(result.current.failure).toBe("forbidden"));
        rerender({ baseBranch: "main", headSha: "a".repeat(40) });
        await waitFor(() => expect(getFiles).toHaveBeenCalledTimes(3));

        expect(result.current.data).toBeUndefined();
    });

    it("does not show the pages read before a coded FORBIDDEN on a later page when the tab is mounted again and its read fails some other way", async () => {
        getFiles.mockReset();
        getFiles
            .mockResolvedValueOnce({ ...page("old.ts"), hasMore: true })
            .mockRejectedValueOnce(denial())
            .mockRejectedValueOnce(new Error("offline"));

        const client = new QueryClient();
        const { result: firstResult, unmount } = mountOnHeadA(client);

        await waitFor(() => expect(firstResult.current.hasNextPage).toBe(true));
        await act(async () => {
            await firstResult.current.fetchNextPage();
        });
        await waitFor(() => expect(firstResult.current.failure).toBe("forbidden"));
        unmount();

        const { result: secondResult } = mountOnHeadA(client);

        await waitFor(() => expect(getFiles).toHaveBeenCalledTimes(3));
        await waitFor(() => expect(secondResult.current.failure).toBe("host_error"));

        expect(secondResult.current.data).toBeUndefined();
    });

    it("reports the latest retry's own answer, not the denial's notice, when Try again turns a reconnect refusal into a rate limit", async () => {
        getFiles.mockReset();
        getFiles.mockResolvedValueOnce({ status: "needs_reconnect" }).mockResolvedValueOnce({ status: "rate_limited" });

        const { result } = mountOnHeadA(new QueryClient());

        await waitFor(() => expect(result.current.failure).toBe("needs_reconnect"));
        act(() => {
            void result.current.retry();
        });
        await waitFor(() => expect(result.current.failure).toBe("rate_limited"));
    });

    it("pauses the read again, and keeps the latest notice, when Try again is refused with another coded denial", async () => {
        getFiles.mockReset();
        getFiles
            .mockRejectedValueOnce(Object.assign(new Error("forbidden"), { code: "FORBIDDEN" }))
            .mockRejectedValueOnce(Object.assign(new Error("unauthorized"), { code: "UNAUTHORIZED" }))
            .mockImplementation(async () => await new Promise(() => {}));

        const { rerender, result } = mountOnHeadA(new QueryClient());

        await waitFor(() => expect(result.current.failure).toBe("forbidden"));
        act(() => {
            void result.current.retry();
        });
        await waitFor(() => expect(result.current.failure).toBe("signed_out"));

        // Nothing here asks the host again: only Try again does, and the notice stays the latest one.
        rerender({ baseBranch: "main", headSha: "a".repeat(40) });

        expect(getFiles).toHaveBeenCalledTimes(2);
        expect(result.current.failure).toBe("signed_out");
    });

    it("reports a coded UNAUTHORIZED as the session having ended, not as the host refusing access", async () => {
        getFiles.mockReset();
        getFiles.mockRejectedValueOnce(Object.assign(new Error("unauthorized"), { code: "UNAUTHORIZED" }));

        const { result } = mountOnHeadA(new QueryClient());

        await waitFor(() => expect(result.current.failure).toBe("signed_out"));

        expect(result.current.data).toBeUndefined();
    });

    it("reads the commit list again for another head, and shows nothing of the earlier head's list while it loads", async () => {
        getFiles.mockReset();
        getFiles
            .mockResolvedValueOnce({ commits: [{ sha: "c1" }], hasMore: false, page: 1, status: "ok" })
            .mockImplementationOnce(async () => await new Promise(() => {}));

        const client = new QueryClient();
        const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children);
        const { rerender, result } = renderHook(
            ({ baseBranch, headSha }: { baseBranch: string; headSha: string }) => usePullRequestCommits(address, headSha, baseBranch, true),
            { initialProps: { baseBranch: "main", headSha: "a".repeat(40) }, wrapper },
        );

        await waitFor(() => expect(result.current.data?.pages).toHaveLength(1));
        rerender({ baseBranch: "main", headSha: "b".repeat(40) });

        expect(getFiles).toHaveBeenCalledTimes(2);
        expect(result.current.data).toBeUndefined();
    });

    it("reads the commit list again when only the base branch changes, so a retarget never offers a commit it left out", async () => {
        getFiles.mockReset();
        getFiles
            .mockResolvedValueOnce({ commits: [{ sha: "c1" }], hasMore: false, page: 1, status: "ok" })
            .mockImplementationOnce(async () => await new Promise(() => {}));

        const client = new QueryClient();
        const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children);
        const { rerender, result } = renderHook(({ baseBranch }: { baseBranch: string }) => usePullRequestCommits(address, "a".repeat(40), baseBranch, true), {
            initialProps: { baseBranch: "main" },
            wrapper,
        });

        await waitFor(() => expect(result.current.data?.pages).toHaveLength(1));
        rerender({ baseBranch: "release" });

        expect(getFiles).toHaveBeenCalledTimes(2);
        expect(result.current.data).toBeUndefined();
    });

    it("lists a page under the comparison the host says it read, not the one asked for, so it is not taken for the current patch", async () => {
        getFiles.mockReset();
        getFiles.mockResolvedValueOnce({ ...page("old.ts"), comparison: { baseBranch: "main", baseSha: "s", headSha: "z".repeat(40) } });

        const { result } = mountOnHeadA(new QueryClient());

        await waitFor(() => expect(result.current.data?.pages).toHaveLength(1));

        expect(result.current.loadedHeadSha).toBe("z".repeat(40));
        expect(result.current.loadedHeadSha).not.toBe("a".repeat(40));
    });

    it("does not combine pages read at different comparisons: it starts over at page one", async () => {
        getFiles.mockReset();
        getFiles
            .mockResolvedValueOnce({ ...page("one.ts"), comparison: { baseBranch: "main", baseSha: "s", headSha: "a".repeat(40) }, hasMore: true })
            .mockResolvedValueOnce({ ...page("two.ts"), comparison: { baseBranch: "main", baseSha: "s", headSha: "y".repeat(40) }, page: 2 })
            .mockImplementation(async () => await new Promise(() => {}));

        const { result } = mountOnHeadA(new QueryClient());

        await waitFor(() => expect(result.current.hasNextPage).toBe(true));
        await act(async () => {
            await result.current.fetchNextPage();
        });
        await waitFor(() => expect(getFiles).toHaveBeenCalledTimes(3));

        expect(getFiles).toHaveBeenLastCalledWith({ ...address, page: 1 });
    });

    it("starts over at page one when only the base commit changes between pages", async () => {
        getFiles.mockReset();
        getFiles
            .mockResolvedValueOnce({ ...page("one.ts"), comparison: { baseBranch: "main", baseSha: "s1", headSha: "a".repeat(40) }, hasMore: true })
            .mockResolvedValueOnce({ ...page("two.ts"), comparison: { baseBranch: "main", baseSha: "s2", headSha: "a".repeat(40) }, page: 2 })
            .mockImplementation(async () => await new Promise(() => {}));

        const { result } = mountOnHeadA(new QueryClient());

        await waitFor(() => expect(result.current.hasNextPage).toBe(true));
        await act(async () => {
            await result.current.fetchNextPage();
        });
        await waitFor(() => expect(getFiles).toHaveBeenCalledTimes(3));

        expect(getFiles).toHaveBeenLastCalledWith({ ...address, page: 1 });
    });

    it("reports the refusal, and returns no patches, when page one was read at another revision and page two is forbidden", async () => {
        getFiles.mockReset();
        getFiles
            .mockResolvedValueOnce({ ...page("one.ts"), comparison: { baseBranch: "main", baseSha: "s", headSha: "z".repeat(40) }, hasMore: true })
            .mockResolvedValueOnce({ status: "forbidden" })
            .mockImplementation(async () => await new Promise(() => {}));

        const { result } = mountOnHeadA(new QueryClient());

        await waitFor(() => expect(result.current.hasNextPage).toBe(true));
        await act(async () => {
            await result.current.fetchNextPage();
        });
        await waitFor(() => expect(result.current.failure).toBe("forbidden"));

        expect(result.current.data).toBeUndefined();
        expect(getFiles).toHaveBeenCalledTimes(2);
    });

    it("reads the commit list again when only the base commit changes", async () => {
        getFiles.mockReset();
        getFiles
            .mockResolvedValueOnce({ commits: [{ sha: "c1" }], hasMore: false, page: 1, status: "ok" })
            .mockImplementationOnce(async () => await new Promise(() => {}));

        const client = new QueryClient();
        const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children);
        const { rerender, result } = renderHook(({ baseSha }: { baseSha: string }) => usePullRequestCommits(address, "a".repeat(40), "main", true, baseSha), {
            initialProps: { baseSha: "s1" },
            wrapper,
        });

        await waitFor(() => expect(result.current.data?.pages).toHaveLength(1));
        rerender({ baseSha: "s2" });

        expect(getFiles).toHaveBeenCalledTimes(2);
        expect(result.current.data).toBeUndefined();
    });

    it("accepts a second page read at the new head when the cache still holds the earlier head's first page", async () => {
        getFiles.mockReset();
        getFiles
            .mockResolvedValueOnce({ ...page("old.ts"), comparison: { baseBranch: "main", baseSha: "s", headSha: "a".repeat(40) } })
            .mockResolvedValueOnce({ ...page("one.ts"), comparison: { baseBranch: "main", baseSha: "s", headSha: "b".repeat(40) }, hasMore: true })
            .mockResolvedValueOnce({ ...page("two.ts"), comparison: { baseBranch: "main", baseSha: "s", headSha: "b".repeat(40) }, page: 2 });

        const client = new QueryClient();
        const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children);
        const { rerender, result } = renderHook(({ headSha }: { headSha: string }) => usePullRequestFiles(address, headSha, "main", true, "s"), {
            initialProps: { headSha: "a".repeat(40) },
            wrapper,
        });

        await waitFor(() => expect(result.current.loadedHeadSha).toBe("a".repeat(40)));
        rerender({ headSha: "b".repeat(40) });
        await waitFor(() => expect(result.current.hasNextPage).toBe(true));
        await act(async () => {
            await result.current.fetchNextPage();
        });

        // No restart: three reads in all, the second page was accepted.
        expect(getFiles).toHaveBeenCalledTimes(3);
        expect(result.current.failure).toBeUndefined();
    });

    it("does not let a superseded first page, arriving late, set the comparison the newer read's pages are held to", async () => {
        getFiles.mockReset();

        let lateFirst: (value: unknown) => void = () => {};

        getFiles
            // Head A's first page, answered only after head B has been asked for and answered.
            .mockImplementationOnce(
                async () =>
                    // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- the settle function is kept for the test to call late
                    await new Promise((resolve) => {
                        lateFirst = resolve;
                    }),
            )
            .mockResolvedValueOnce({ ...page("one.ts"), comparison: { baseBranch: "main", baseSha: "s", headSha: "b".repeat(40) }, hasMore: true })
            .mockResolvedValueOnce({ ...page("two.ts"), comparison: { baseBranch: "main", baseSha: "s", headSha: "b".repeat(40) }, page: 2 });

        const client = new QueryClient();
        const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children);
        const { rerender, result } = renderHook(({ headSha }: { headSha: string }) => usePullRequestFiles(address, headSha, "main", true, "s"), {
            initialProps: { headSha: "a".repeat(40) },
            wrapper,
        });

        rerender({ headSha: "b".repeat(40) });
        await waitFor(() => expect(result.current.hasNextPage).toBe(true));
        await act(async () => {
            lateFirst({ ...page("stale.ts"), comparison: { baseBranch: "main", baseSha: "other", headSha: "z".repeat(40) } });
        });
        await act(async () => {
            await result.current.fetchNextPage();
        });

        // The second page of head B is accepted: no restart, no failure.
        expect(getFiles).toHaveBeenCalledTimes(3);
        expect(result.current.failure).toBeUndefined();
    });

    it("does not let a page from another comparison become the baseline when the Files tab is opened again", async () => {
        getFiles.mockReset();
        getFiles
            .mockResolvedValueOnce({ ...page("one.ts"), comparison: { baseBranch: "main", baseSha: "s", headSha: "a".repeat(40) }, hasMore: true })
            // After the tab was reopened, the next page comes from an earlier comparison.
            .mockResolvedValueOnce({ ...page("old.ts"), comparison: { baseBranch: "main", baseSha: "s", headSha: "z".repeat(40) }, page: 2 })
            .mockImplementation(async () => await new Promise(() => {}));

        const client = new QueryClient();
        const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children);
        const open = () =>
            renderHook(() => usePullRequestFiles(address, "a".repeat(40), "main", true, "s"), {
                wrapper,
            });
        const { result: before, unmount } = open();

        await waitFor(() => expect(before.current.hasNextPage).toBe(true));
        unmount();

        const { result } = open();

        await waitFor(() => expect(result.current.hasNextPage).toBe(true));
        await act(async () => {
            await result.current.fetchNextPage();
        });
        await waitFor(() => expect(getFiles).toHaveBeenCalledTimes(3));

        // The page was refused as not the first page's comparison: the read starts over at page one.
        expect(getFiles).toHaveBeenLastCalledWith(expect.objectContaining({ page: 1 }));
    });

    it("holds a later page to the list that stayed after a refetch failed, not to the first page that never got in", async () => {
        getFiles.mockReset();
        getFiles
            .mockResolvedValueOnce({ ...page("one.ts"), comparison: { baseBranch: "main", baseSha: "s", headSha: "a".repeat(40) }, hasMore: true })
            .mockResolvedValueOnce({ ...page("two.ts"), comparison: { baseBranch: "main", baseSha: "s", headSha: "a".repeat(40) }, hasMore: true, page: 2 })
            // The refetch: its first page names a new comparison, and its second page fails.
            .mockResolvedValueOnce({ ...page("new.ts"), comparison: { baseBranch: "main", baseSha: "s", headSha: "n".repeat(40) }, hasMore: true })
            .mockRejectedValueOnce(new Error("page 2 failed"))
            // The next page of the list that stayed.
            .mockResolvedValueOnce({ ...page("three.ts"), comparison: { baseBranch: "main", baseSha: "s", headSha: "a".repeat(40) }, page: 3 });

        const client = new QueryClient();
        const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children);
        const { result } = renderHook(() => usePullRequestFiles(address, "a".repeat(40), "main", true, "s"), { wrapper });

        await waitFor(() => expect(result.current.hasNextPage).toBe(true));
        await act(async () => {
            await result.current.fetchNextPage();
        });
        await waitFor(() => expect(result.current.data?.pages).toHaveLength(2));
        await act(async () => {
            await result.current.refetch();
        });
        await waitFor(() => expect(result.current.isFetching).toBe(false));
        await act(async () => {
            await result.current.fetchNextPage();
        });

        // The third page matches the list that is on screen: accepted into it, with no restart.
        await waitFor(() => expect(result.current.data?.pages).toHaveLength(3));

        expect(getFiles).toHaveBeenCalledTimes(5);
    });

    it("starts the commit list over, and appends nothing, when a later page names no comparison at all (an older server) after a verified first page", async () => {
        getFiles.mockReset();
        getFiles
            .mockResolvedValueOnce({
                commits: [{ sha: "c1" }],
                comparison: { baseBranch: "main", baseSha: "s", headSha: "a".repeat(40) },
                hasMore: true,
                page: 1,
                status: "ok",
            })
            .mockResolvedValueOnce({ commits: [{ sha: "c2" }], hasMore: false, page: 2, status: "ok" })
            .mockImplementation(async () => await new Promise(() => {}));

        const client = new QueryClient();
        const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children);
        const { result } = renderHook(() => usePullRequestCommits(address, "a".repeat(40), "main", true, "s"), { wrapper });

        await waitFor(() => expect(result.current.hasNextPage).toBe(true));
        await act(async () => {
            await result.current.fetchNextPage();
        });
        await waitFor(() => expect(getFiles).toHaveBeenCalledTimes(3));

        expect(getFiles).toHaveBeenLastCalledWith(expect.objectContaining({ page: 1 }));
        expect((result.current.data?.pages ?? []).flatMap((entry) => ("commits" in entry ? entry.commits : []))).not.toContainEqual({ sha: "c2" });
    });

    it.each(["files", "commits"] as const)(
        "does not read the header again for a %s host error or comparison mismatch that lands after the grant it was read under ended",
        async (hook) => {
            const late = deferred<unknown>();

            getFiles.mockReset();
            getFiles.mockReturnValueOnce(late.promise);

            const client = new QueryClient();
            const invalidate = vi.spyOn(client, "invalidateQueries");
            const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children);
            const { unmount } = renderHook(
                () =>
                    hook === "files"
                        ? usePullRequestFiles(address, "a".repeat(40), "main", true, "s")
                        : usePullRequestCommits(address, "a".repeat(40), "main", true, "s"),
                { wrapper },
            );

            await waitFor(() => expect(getFiles).toHaveBeenCalledTimes(1));
            unmount();
            act(() => {
                endDevelopGrant(["user"]);
            });
            invalidate.mockClear();

            await act(async () => {
                late.resolve({ status: "host_error" });
                await late.promise;
                await Promise.resolve();
            });

            expect(invalidate).not.toHaveBeenCalledWith({ queryKey: ["develop", "user", "pull", address] });
        },
    );

    it("does not read the header again for a successful files page of another comparison that lands after the grant it was read under ended", async () => {
        const late = deferred<unknown>();

        getFiles.mockReset();
        getFiles.mockReturnValueOnce(late.promise);

        const client = new QueryClient();
        const invalidate = vi.spyOn(client, "invalidateQueries");
        const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children);
        const { unmount } = renderHook(() => usePullRequestFiles(address, "a".repeat(40), "main", true, "s"), { wrapper });

        await waitFor(() => expect(getFiles).toHaveBeenCalledTimes(1));
        unmount();
        act(() => {
            endDevelopGrant(["user"]);
        });
        invalidate.mockClear();

        await act(async () => {
            late.resolve({ ...page("old.ts"), comparison: { baseBranch: "main", baseSha: "s", headSha: "z".repeat(40) } });
            await late.promise;
            await Promise.resolve();
        });

        expect(invalidate).not.toHaveBeenCalledWith({ queryKey: ["develop", "user", "pull", address] });
    });

    it("starts the commit list over, and appends nothing, when the commit set changes between page reads", async () => {
        getFiles.mockReset();
        getFiles
            .mockResolvedValueOnce({
                commits: [{ sha: "c1" }],
                comparison: { baseBranch: "main", baseSha: "s", headSha: "a".repeat(40) },
                hasMore: true,
                page: 1,
                status: "ok",
            })
            // A force-push came between the pages.
            .mockResolvedValueOnce({
                commits: [{ sha: "c2" }],
                comparison: { baseBranch: "main", baseSha: "s", headSha: "f".repeat(40) },
                hasMore: false,
                page: 2,
                status: "ok",
            })
            .mockImplementation(async () => await new Promise(() => {}));

        const client = new QueryClient();
        const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children);
        const { result } = renderHook(() => usePullRequestCommits(address, "a".repeat(40), "main", true, "s"), { wrapper });

        await waitFor(() => expect(result.current.hasNextPage).toBe(true));
        await act(async () => {
            await result.current.fetchNextPage();
        });
        await waitFor(() => expect(getFiles).toHaveBeenCalledTimes(3));

        // The second page names another comparison: the read starts over at page one, with nothing appended.
        expect(getFiles).toHaveBeenLastCalledWith(expect.objectContaining({ page: 1 }));
        const listed = (result.current.data?.pages ?? []).flatMap((entry) => ("commits" in entry ? entry.commits : []));

        expect(listed).not.toContainEqual({ sha: "c2" });
    });

    it("does not cache a commits page read at another comparison than the header names", async () => {
        getFiles.mockReset();
        getFiles.mockResolvedValueOnce({
            commits: [{ sha: "c1" }],
            comparison: { baseBranch: "main", baseSha: "s", headSha: "f".repeat(40) },
            hasMore: false,
            page: 1,
            status: "ok",
        });

        const client = new QueryClient();
        const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children);
        const { result } = renderHook(() => usePullRequestCommits(address, "a".repeat(40), "main", true, "s"), { wrapper });

        await waitFor(() => expect(result.current.isError).toBe(true));

        expect(result.current.data).toBeUndefined();
    });

    it("shows no commit rows after Load more was denied while the tab was closed, a header refresh succeeded and the reopened read fails on the network", async () => {
        const late = deferred<unknown>();
        const first = {
            commits: [{ sha: "c1" }],
            comparison: { baseBranch: "main", baseSha: "s", headSha: "a".repeat(40) },
            hasMore: true,
            page: 1,
            status: "ok",
        };

        getFiles.mockReset();
        getFiles.mockResolvedValueOnce(first).mockReturnValueOnce(late.promise);

        const client = new QueryClient();
        const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children);
        const mount = () => renderHook(() => usePullRequestCommits(address, "a".repeat(40), "main", true, "s"), { wrapper });
        const view = mount();

        await waitFor(() => expect(view.result.current.hasNextPage).toBe(true));
        act(() => {
            void view.result.current.fetchNextPage();
        });
        await waitFor(() => expect(getFiles).toHaveBeenCalledTimes(2));
        view.unmount();

        await act(async () => {
            late.reject(Object.assign(new Error("forbidden"), { code: "FORBIDDEN" }));
            await late.promise.catch(() => {});
        });
        // The header read again afterwards succeeds.
        client.setQueryData(["develop", "user", "pull", address], { status: "ok" });
        getFiles.mockRejectedValueOnce(new Error("network"));

        const { result: reopenedResult } = mount();

        await act(async () => {
            await reopenedResult.current.retry();
        });
        await waitFor(() => expect(reopenedResult.current.isFetching).toBe(false));

        expect(reopenedResult.current.denial).toBe("forbidden");
        expect((reopenedResult.current.data?.pages ?? []).flatMap((entry) => ("commits" in entry ? entry.commits : []))).toEqual([]);
    });

    it("keeps reporting an unresolved access denial through a later notice", async () => {
        getFiles.mockReset();
        getFiles.mockResolvedValueOnce({ status: "forbidden" }).mockResolvedValueOnce({ status: "rate_limited" });

        const { result } = mountOnHeadA(new QueryClient());

        await waitFor(() => expect(result.current.failure).toBe("forbidden"));
        act(() => {
            void result.current.retry();
        });
        await waitFor(() => expect(result.current.failure).toBe("rate_limited"));

        expect(result.current.denied).toBe(true);
    });

    it("does not cache a commits page that was read under another account than the session's", async () => {
        getFiles.mockReset();
        getFiles.mockResolvedValueOnce({ commits: [{ sha: "c1" }], hasMore: false, page: 1, readAs: "someone-else", status: "ok" });

        const client = new QueryClient();
        const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children);
        const { result } = renderHook(() => usePullRequestCommits(address, "a".repeat(40), "main", true, "s"), { wrapper });

        await waitFor(() => expect(result.current.isError).toBe(true));

        expect(result.current.data).toBeUndefined();
    });

    it("does not cache a files page that was read under another account than the session's, and caches one read under its own", async () => {
        const comparison = { baseBranch: "main", baseSha: "s", headSha: "a".repeat(40) };

        getFiles.mockReset();
        getFiles
            .mockResolvedValueOnce({ ...page("private.ts"), comparison, readAs: "someone-else" })
            .mockResolvedValueOnce({ ...page("own.ts"), comparison, readAs: "user" });

        const client = new QueryClient();
        const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children);
        const { result } = renderHook(() => usePullRequestFiles(address, "a".repeat(40), "main", true, "s"), { wrapper });

        await waitFor(() => expect(result.current.isError).toBe(true));

        expect(result.current.data).toBeUndefined();
        expect(client.getQueryData(["develop", "user", "files", address, "a".repeat(40), "main", "s"])).toBeUndefined();

        await act(async () => {
            await result.current.refetch();
        });
        await waitFor(() => expect(result.current.data?.pages[0]).toMatchObject({ files: [{ path: "own.ts" }] }));
    });

    it("keeps hiding the commits when Commits is opened again after a denial and a retry that failed another way", async () => {
        getFiles.mockReset();
        getFiles
            .mockResolvedValueOnce({
                commits: [{ sha: "c1" }],
                comparison: { baseBranch: "main", baseSha: "s", headSha: "a".repeat(40) },
                hasMore: true,
                page: 1,
                status: "ok",
            })
            .mockRejectedValueOnce(Object.assign(new Error("denied"), { code: "UNAUTHORIZED" }))
            .mockRejectedValue(new Error("network"));

        const client = new QueryClient();
        const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children);
        const { result, unmount } = renderHook(() => usePullRequestCommits(address, "a".repeat(40), "main", true, "s"), { wrapper });

        await waitFor(() => expect(result.current.hasNextPage).toBe(true));
        await act(async () => {
            await result.current.fetchNextPage();
        });
        await waitFor(() => expect(result.current.denial).toBe("signed_out"));
        await act(async () => {
            await result.current.refetch();
        });
        await waitFor(() => expect(result.current.error?.message).toBe("network"));
        // The retry that failed another way does not bring the commits back, in the view that read them.
        expect(result.current.denial).toBe("signed_out");
        unmount();

        // The query still holds the commit rows read before the denial; the reopened view must not be handed them as readable.
        const { result: again } = renderHook(() => usePullRequestCommits(address, "a".repeat(40), "main", true, "s"), { wrapper });

        expect(again.current.denial).toBe("signed_out");
        await waitFor(() => expect(again.current.isFetching).toBe(false));

        expect(again.current.denial).toBe("signed_out");
    });

    it("does not ask for the pull request header again when an obsolete commits read, for a comparison the header has left, is answered with a host error", async () => {
        const late = deferred<{ status: "host_error" }>();

        getFiles.mockReset();
        getFiles.mockReturnValueOnce(late.promise);

        const client = new QueryClient();
        const invalidate = vi.spyOn(client, "invalidateQueries");
        const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children);

        renderHook(() => usePullRequestCommits(address, "a".repeat(40), "main", true, "s"), { wrapper });
        await waitFor(() => expect(getFiles).toHaveBeenCalledTimes(1));
        // The reviewer moved on: the header now names another head.
        client.setQueryData(["develop", "user", "pull", address], { detail: { baseBranch: "main", headSha: "b".repeat(40) }, status: "ok" });
        await act(async () => {
            late.resolve({ status: "host_error" });
            await Promise.resolve();
        });

        expect(invalidate).not.toHaveBeenCalledWith({ queryKey: ["develop", "user", "pull", address] });
    });

    it("does not ask for the pull request header again when an obsolete files read, for a comparison the header has left, is answered with a host error", async () => {
        const late = deferred<{ status: "host_error" }>();

        getFiles.mockReset();
        getFiles.mockReturnValueOnce(late.promise);

        const client = new QueryClient();
        const invalidate = vi.spyOn(client, "invalidateQueries");
        const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children);

        renderHook(() => usePullRequestFiles(address, "a".repeat(40), "main", true, "s"), { wrapper });
        await waitFor(() => expect(getFiles).toHaveBeenCalledTimes(1));
        // The reviewer moved on: the header now names another head.
        client.setQueryData(["develop", "user", "pull", address], { detail: { baseBranch: "main", headSha: "b".repeat(40) }, status: "ok" });
        await act(async () => {
            late.resolve({ status: "host_error" });
            await Promise.resolve();
        });

        expect(invalidate).not.toHaveBeenCalledWith({ queryKey: ["develop", "user", "pull", address] });
    });

    it("does not ask for the pull request header again when an obsolete files page names another comparison than the one the header has moved to", async () => {
        const late = deferred<ReturnType<typeof page>>();

        getFiles.mockReset();
        getFiles.mockReturnValueOnce(late.promise);

        const client = new QueryClient();
        const invalidate = vi.spyOn(client, "invalidateQueries");
        const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children);

        renderHook(() => usePullRequestFiles(address, "a".repeat(40), "main", true, "s"), { wrapper });
        await waitFor(() => expect(getFiles).toHaveBeenCalledTimes(1));
        client.setQueryData(["develop", "user", "pull", address], { detail: { baseBranch: "main", baseSha: "s", headSha: "b".repeat(40) }, status: "ok" });
        await act(async () => {
            late.resolve({ ...page("old.ts"), comparison: { baseBranch: "main", baseSha: "s", headSha: "c".repeat(40) } } as ReturnType<typeof page>);
            await Promise.resolve();
        });

        expect(invalidate).not.toHaveBeenCalledWith({ queryKey: ["develop", "user", "pull", address] });
    });

    it("drops the patches a mounted Files view retained when an earlier comparison's read is denied after the reviewer moved on", async () => {
        const early = deferred<{ status: "forbidden" }>();

        getFiles.mockReset();
        getFiles
            .mockReturnValueOnce(early.promise)
            .mockResolvedValueOnce(page("current.ts"))
            .mockReturnValue(new Promise(() => {}));

        const client = new QueryClient();
        const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children);
        const { rerender, result } = renderHook(({ headSha }: { headSha: string }) => usePullRequestFiles(address, headSha, "main", true, "s"), {
            initialProps: { headSha: "a".repeat(40) },
            wrapper,
        });

        await waitFor(() => expect(getFiles).toHaveBeenCalledTimes(1));
        rerender({ headSha: "b".repeat(40) });
        await waitFor(() => expect(result.current.data?.pages[0]).toMatchObject({ files: [{ path: "current.ts" }] }));
        // The header refresh that the denial starts is not answered in time: nothing else tells the view that access is gone.
        await act(async () => {
            early.resolve({ status: "forbidden" });
            await Promise.resolve();
        });

        await waitFor(() => expect(result.current.denied).toBe(true));
        expect(result.current.data).toBeUndefined();
    });

    it("still asks for the pull request header again when the commits tab was left on the same comparison and its read is answered with a host error", async () => {
        const late = deferred<{ status: "host_error" }>();

        getFiles.mockReset();
        getFiles.mockReturnValueOnce(late.promise);

        const client = new QueryClient();
        const invalidate = vi.spyOn(client, "invalidateQueries");
        const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children);
        const { unmount } = renderHook(() => usePullRequestCommits(address, "a".repeat(40), "main", true, "s"), { wrapper });

        await waitFor(() => expect(getFiles).toHaveBeenCalledTimes(1));
        client.setQueryData(["develop", "user", "pull", address], { detail: { baseBranch: "main", headSha: "a".repeat(40) }, status: "ok" });
        unmount();
        await act(async () => {
            late.resolve({ status: "host_error" });
            await Promise.resolve();
        });

        expect(invalidate).toHaveBeenCalledWith({ queryKey: ["develop", "user", "pull", address] });
    });

    it("asks for the pull request header again when a later commits page is refused, since the comparison may have moved", async () => {
        getFiles.mockReset();
        getFiles
            .mockResolvedValueOnce({
                commits: [{ sha: "c1" }],
                comparison: { baseBranch: "main", baseSha: "s", headSha: "a".repeat(40) },
                hasMore: true,
                page: 1,
                status: "ok",
            })
            .mockResolvedValueOnce({ status: "host_error" });

        const client = new QueryClient();
        const invalidate = vi.spyOn(client, "invalidateQueries");
        const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children);
        const { result } = renderHook(() => usePullRequestCommits(address, "a".repeat(40), "main", true, "s"), { wrapper });

        await waitFor(() => expect(result.current.hasNextPage).toBe(true));
        await act(async () => {
            await result.current.fetchNextPage();
        });

        expect(invalidate).toHaveBeenCalledWith({ queryKey: ["develop", "user", "pull", address] });
    });

    it("asks for the pull request header again when a later files page is refused, since the comparison may have moved", async () => {
        getFiles.mockReset();
        getFiles
            .mockResolvedValueOnce({ ...page("one.ts"), comparison: { baseBranch: "main", baseSha: "s", headSha: "a".repeat(40) }, hasMore: true })
            .mockResolvedValueOnce({ status: "host_error" });

        const client = new QueryClient();
        const invalidate = vi.spyOn(client, "invalidateQueries");
        const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children);
        const { result } = renderHook(() => usePullRequestFiles(address, "a".repeat(40), "main", true, "s"), { wrapper });

        await waitFor(() => expect(result.current.hasNextPage).toBe(true));
        await act(async () => {
            await result.current.fetchNextPage();
        });

        expect(invalidate).toHaveBeenCalledWith({ queryKey: ["develop", "user", "pull", address] });
    });

    it("purges only the accounts a grant ended for in another tab, and leaves another account's reads", async () => {
        const { usePullRequest } = await import("./use-develop");
        const client = new QueryClient();
        const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children);

        renderHook(() => usePullRequest(undefined), { wrapper });
        client.setQueryData(["develop", "account-a", "pull", address], { status: "ok" });
        client.setQueryData(["develop", "account-b", "pull", address], { status: "ok" });

        const other = new BroadcastChannel("neore-develop-grant");

        act(() => {
            other.postMessage({ accounts: ["account-a"], from: "another-tab" });
        });
        await waitFor(() => expect(client.getQueryData(["develop", "account-a", "pull", address])).toBeUndefined());

        expect(client.getQueryData(["develop", "account-b", "pull", address])).toBeDefined();
        other.close();
    });

    it("drops the commits cached under other comparisons when the current comparison's read is refused for access", async () => {
        getFiles.mockReset();
        getFiles.mockResolvedValueOnce({ status: "forbidden" });

        const client = new QueryClient();
        const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children);
        const other = ["develop", "user", "commits", address, "b".repeat(40), "main", "s"];

        client.setQueryData(other, { pageParams: [1], pages: [{ commits: [{ sha: "c1" }], page: 1, status: "ok" }] });
        renderHook(() => usePullRequestCommits(address, "a".repeat(40), "main", true, "s"), { wrapper });

        await waitFor(() => expect(client.getQueryData(other)).toBeUndefined());
    });

    it("asks for the pull request header again when the first files page is refused, since the comparison may have moved", async () => {
        getFiles.mockReset();
        getFiles.mockResolvedValueOnce({ status: "host_error" });

        const client = new QueryClient();
        const invalidate = vi.spyOn(client, "invalidateQueries");
        const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children);

        renderHook(() => usePullRequestFiles(address, "a".repeat(40), "main", true, "s"), { wrapper });

        await waitFor(() => expect(invalidate).toHaveBeenCalledWith({ queryKey: ["develop", "user", "pull", address] }));
    });

    it("asks for the pull request header again when the first commits page is refused, since the comparison may have moved", async () => {
        getFiles.mockReset();
        getFiles.mockResolvedValueOnce({ status: "host_error" });

        const client = new QueryClient();
        const invalidate = vi.spyOn(client, "invalidateQueries");
        const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children);

        renderHook(() => usePullRequestCommits(address, "a".repeat(40), "main", true, "s"), { wrapper });

        await waitFor(() => expect(invalidate).toHaveBeenCalledWith({ queryKey: ["develop", "user", "pull", address] }));
    });

    it("adds the missing commits page when the next page is asked for again after it threw, which a refresh of the listed pages would not", async () => {
        const comparison = { baseBranch: "main", baseSha: "s", headSha: "a".repeat(40) };

        getFiles.mockReset();
        getFiles
            .mockResolvedValueOnce({ commits: [{ sha: "c1" }], comparison, hasMore: true, page: 1, status: "ok" })
            .mockRejectedValueOnce(new Error("network"))
            .mockResolvedValueOnce({ commits: [{ sha: "c2" }], comparison, hasMore: false, page: 2, status: "ok" });

        const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client: new QueryClient() }, children);
        const { result } = renderHook(() => usePullRequestCommits(address, "a".repeat(40), "main", true, "s"), { wrapper });

        await waitFor(() => expect(result.current.hasNextPage).toBe(true));
        await act(async () => {
            await result.current.fetchNextPage();
        });
        await waitFor(() => expect(result.current.isFetchNextPageError).toBe(true));
        expect(result.current.data?.pages).toHaveLength(1);

        await act(async () => {
            await result.current.retry();
        });
        await waitFor(() => expect(result.current.data?.pages).toHaveLength(2));

        expect(result.current.data?.pages[1]).toMatchObject({ commits: [{ sha: "c2" }], page: 2 });
        expect(result.current.isError).toBe(false);
    });

    it("reads the commits again from page one on retry when the first page was refused", async () => {
        const comparison = { baseBranch: "main", baseSha: "s", headSha: "a".repeat(40) };

        getFiles.mockReset();
        getFiles
            .mockResolvedValueOnce({ status: "rate_limited" })
            .mockResolvedValueOnce({ commits: [{ sha: "c1" }], comparison, hasMore: false, page: 1, status: "ok" });

        const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client: new QueryClient() }, children);
        const { result } = renderHook(() => usePullRequestCommits(address, "a".repeat(40), "main", true, "s"), { wrapper });

        await waitFor(() => expect(result.current.data?.pages[0]).toMatchObject({ status: "rate_limited" }));
        await act(async () => {
            await result.current.retry();
        });
        await waitFor(() => expect(result.current.data?.pages[0]).toMatchObject({ commits: [{ sha: "c1" }], status: "ok" }));

        expect(getFiles).toHaveBeenLastCalledWith(expect.objectContaining({ page: 1 }));
    });

    it("keeps superseded commits hidden when retry follows a list that ended in a refused page", async () => {
        const own = { baseBranch: "main", baseSha: "s", headSha: "a".repeat(40) };

        getFiles.mockReset();
        getFiles
            .mockResolvedValueOnce({ commits: [{ sha: "c1" }], comparison: own, hasMore: true, page: 1, status: "ok" })
            .mockResolvedValueOnce({ status: "rate_limited" })
            // A refresh finds the host at another comparison on page one.
            .mockResolvedValueOnce({ commits: [{ sha: "c9" }], comparison: { ...own, headSha: "f".repeat(40) }, hasMore: false, page: 1, status: "ok" })
            .mockResolvedValue({ commits: [{ sha: "c2" }], comparison: own, hasMore: false, page: 2, status: "ok" });

        const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client: new QueryClient() }, children);
        const { result } = renderHook(() => usePullRequestCommits(address, "a".repeat(40), "main", true, "s"), { wrapper });

        await waitFor(() => expect(result.current.hasNextPage).toBe(true));
        await act(async () => {
            await result.current.fetchNextPage();
        });
        await waitFor(() => expect(result.current.data?.pages[1]).toMatchObject({ status: "rate_limited" }));
        await act(async () => {
            await result.current.refetch();
        });
        await waitFor(() => expect(result.current.isError).toBe(true));
        expect(result.current.data).toBeUndefined();

        await act(async () => {
            await result.current.retry();
        });

        // The old rows are not brought back by a page filled in after them.
        expect(JSON.stringify(result.current.data ?? null)).not.toContain('"c1"');
    });

    it("asks for the pull request header again when a commits denial lands after the tab was left", async () => {
        const late = deferred<{ status: "forbidden" }>();

        getFiles.mockReset();
        getFiles.mockReturnValueOnce(late.promise);

        const client = new QueryClient();
        const invalidate = vi.spyOn(client, "invalidateQueries");
        const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children);
        const { unmount } = renderHook(() => usePullRequestCommits(address, "a".repeat(40), "main", true, "s"), { wrapper });

        await waitFor(() => expect(getFiles).toHaveBeenCalledTimes(1));
        unmount();
        await act(async () => {
            late.resolve({ status: "forbidden" });
            await Promise.resolve();
        });

        expect(invalidate).toHaveBeenCalledWith({ queryKey: ["develop", "user", "pull", address] });
    });

    it("asks for the pull request header again when a files denial lands after the tab was left", async () => {
        const late = deferred<{ status: "forbidden" }>();

        getFiles.mockReset();
        getFiles.mockReturnValueOnce(late.promise);

        const client = new QueryClient();
        const invalidate = vi.spyOn(client, "invalidateQueries");
        const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children);
        const { unmount } = renderHook(() => usePullRequestFiles(address, "a".repeat(40), "main", true, "s"), { wrapper });

        await waitFor(() => expect(getFiles).toHaveBeenCalledTimes(1));
        unmount();
        await act(async () => {
            late.resolve({ status: "forbidden" });
            await Promise.resolve();
        });

        expect(invalidate).toHaveBeenCalledWith({ queryKey: ["develop", "user", "pull", address] });
    });

    it.each([
        { hook: "files", kind: "returned refusal" },
        { hook: "files", kind: "thrown denial" },
        { hook: "commits", kind: "returned refusal" },
        { hook: "commits", kind: "thrown denial" },
    ] as const)("ignores a $hook $kind that lands after the grant it was read under ended: no eviction, no header refresh", async ({ hook, kind }) => {
        const late = deferred<{ status: "forbidden" }>();

        getFiles.mockReset();
        getFiles.mockReturnValueOnce(
            kind === "returned refusal"
                ? late.promise
                : late.promise.then(() => {
                      throw Object.assign(new Error("denied"), { code: "FORBIDDEN" });
                  }),
        );

        const client = new QueryClient();
        const invalidate = vi.spyOn(client, "invalidateQueries");
        const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children);
        const fresh = ["develop", "user", hook, address, "b".repeat(40), "main", "s"];

        const { unmount } = renderHook(
            () =>
                hook === "files"
                    ? usePullRequestFiles(address, "a".repeat(40), "main", true, "s")
                    : usePullRequestCommits(address, "a".repeat(40), "main", true, "s"),
            { wrapper },
        );

        await waitFor(() => expect(getFiles).toHaveBeenCalledTimes(1));
        unmount();

        // The reviewer disconnects and connects again; what is read under the new grant is cached.
        act(() => {
            endDevelopGrant(["user"]);
        });
        client.setQueryData(fresh, { pageParams: [1], pages: [{ page: 1, status: "ok" }] });

        await act(async () => {
            late.resolve({ status: "forbidden" });
            await late.promise;
            await Promise.resolve();
        });

        expect(invalidate).not.toHaveBeenCalledWith({ queryKey: ["develop", "user", "pull", address] });
        expect(client.getQueryData(fresh)).toBeDefined();
    });

    it("evicts the files and commits cached under other comparisons when a files denial lands after the tab was left", async () => {
        const late = deferred<{ status: "forbidden" }>();

        getFiles.mockReset();
        getFiles.mockReturnValueOnce(late.promise);

        const client = new QueryClient();
        const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children);
        const otherFiles = ["develop", "user", "files", address, "b".repeat(40), "main", "s"];
        const otherCommits = ["develop", "user", "commits", address, "b".repeat(40), "main", "s"];

        client.setQueryData(otherFiles, { pageParams: [1], pages: [{ files: [{ path: "old.ts" }], page: 1, status: "ok" }] });
        client.setQueryData(otherCommits, { pageParams: [1], pages: [{ commits: [{ sha: "c1" }], page: 1, status: "ok" }] });

        const { unmount } = renderHook(() => usePullRequestFiles(address, "a".repeat(40), "main", true, "s"), { wrapper });

        await waitFor(() => expect(getFiles).toHaveBeenCalledTimes(1));
        unmount();
        await act(async () => {
            late.resolve({ status: "forbidden" });
            await Promise.resolve();
        });

        // No view was left to evict them, and the header refresh may still fail: the read itself drops what the account may no longer see.
        expect(client.getQueryData(otherFiles)).toBeUndefined();
        expect(client.getQueryData(otherCommits)).toBeUndefined();
    });

    it("evicts the files and commits cached under other comparisons when a commits read is rejected with a coded denial after the tab was left", async () => {
        const late = deferred<never>();

        getFiles.mockReset();
        getFiles.mockReturnValueOnce(late.promise);

        const client = new QueryClient();
        const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children);
        const otherFiles = ["develop", "user", "files", address, "b".repeat(40), "main", "s"];
        const otherCommits = ["develop", "user", "commits", address, "b".repeat(40), "main", "s"];

        client.setQueryData(otherFiles, { pageParams: [1], pages: [{ files: [{ path: "old.ts" }], page: 1, status: "ok" }] });
        client.setQueryData(otherCommits, { pageParams: [1], pages: [{ commits: [{ sha: "c1" }], page: 1, status: "ok" }] });

        const { unmount } = renderHook(() => usePullRequestCommits(address, "a".repeat(40), "main", true, "s"), { wrapper });

        await waitFor(() => expect(getFiles).toHaveBeenCalledTimes(1));
        unmount();
        await act(async () => {
            late.reject({ code: "FORBIDDEN" });
            await Promise.resolve();
        });

        expect(client.getQueryData(otherFiles)).toBeUndefined();
        expect(client.getQueryData(otherCommits)).toBeUndefined();
    });

    it("asks for the missing commits page again when it came back refused, which a refresh of the listed pages would not", async () => {
        const comparison = { baseBranch: "main", baseSha: "s", headSha: "a".repeat(40) };

        getFiles.mockReset();
        getFiles
            .mockResolvedValueOnce({ commits: [{ sha: "c1" }], comparison, hasMore: true, page: 1, status: "ok" })
            .mockResolvedValueOnce({ status: "rate_limited" })
            .mockResolvedValueOnce({ commits: [{ sha: "c2" }], comparison, hasMore: false, page: 2, status: "ok" });

        const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client: new QueryClient() }, children);
        const { result } = renderHook(() => usePullRequestCommits(address, "a".repeat(40), "main", true, "s"), { wrapper });

        await waitFor(() => expect(result.current.hasNextPage).toBe(true));
        await act(async () => {
            await result.current.fetchNextPage();
        });
        await waitFor(() => expect(result.current.data?.pages[1]).toMatchObject({ status: "rate_limited" }));

        await act(async () => {
            await result.current.retry();
        });
        await waitFor(() => expect(result.current.data?.pages).toHaveLength(2));

        expect(getFiles).toHaveBeenLastCalledWith(expect.objectContaining({ page: 2 }));
        expect(result.current.data?.pages[1]).toMatchObject({ commits: [{ sha: "c2" }], page: 2, status: "ok" });
    });

    /** Mounts the hook on a fresh client, and returns the spy on the client's invalidation: the pull request header is asked for under the same key whichever read was denied. */
    const mountWatchingInvalidation = (mount: () => unknown) => {
        const client = new QueryClient();
        const invalidate = vi.spyOn(client, "invalidateQueries");
        const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children);

        renderHook(mount, { wrapper });

        return invalidate;
    };
    const headerRefresh = () => {
        return { queryKey: ["develop", "user", "pull", address] };
    };

    it("asks for the pull request header again when a files read is refused for access, so merging and editing wait for it", async () => {
        getFiles.mockReset();
        getFiles.mockResolvedValueOnce({ status: "forbidden" });

        const invalidate = mountWatchingInvalidation(() => usePullRequestFiles(address, "a".repeat(40), "main", true, "s"));

        await waitFor(() => expect(invalidate).toHaveBeenCalledWith(headerRefresh()));
    });

    it("asks for the pull request header again when a files read is rejected with a coded denial", async () => {
        getFiles.mockReset();
        getFiles.mockRejectedValueOnce(Object.assign(new Error("denied"), { code: "FORBIDDEN" }));

        const invalidate = mountWatchingInvalidation(() => usePullRequestFiles(address, "a".repeat(40), "main", true, "s"));

        await waitFor(() => expect(invalidate).toHaveBeenCalledWith(headerRefresh()));
    });

    it("asks for the pull request header again when a commits read is refused for access", async () => {
        getFiles.mockReset();
        getFiles.mockResolvedValueOnce({ status: "forbidden" });

        const invalidate = mountWatchingInvalidation(() => usePullRequestCommits(address, "a".repeat(40), "main", true, "s"));

        await waitFor(() => expect(invalidate).toHaveBeenCalledWith(headerRefresh()));
    });

    it("asks for the pull request header again when a commits read is rejected with a coded denial", async () => {
        getFiles.mockReset();
        getFiles.mockRejectedValueOnce(Object.assign(new Error("denied"), { code: "UNAUTHORIZED" }));

        const invalidate = mountWatchingInvalidation(() => usePullRequestCommits(address, "a".repeat(40), "main", true, "s"));

        await waitFor(() => expect(invalidate).toHaveBeenCalledWith(headerRefresh()));
    });

    describe("a denial and the cached pull request header", () => {
        const headerKey = ["develop", "user", "pull", address];
        const header = { detail: { baseBranch: "main", description: "private text", title: "private title" }, leftOut: { commits: 0, files: 0 }, status: "ok" };
        const seeded = () => {
            const client = new QueryClient();

            client.setQueryData(headerKey, header);

            return client;
        };

        it.each(["forbidden", "needs_reconnect", "not_connected", "not_found"])(
            "marks the cached header as refused (%s) when a files read is refused, so no private detail stays behind a failed refresh",
            async (status) => {
                getFiles.mockReset();
                getFiles.mockResolvedValueOnce({ status });

                const client = seeded();
                const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children);

                renderHook(() => usePullRequestFiles(address, "a".repeat(40), "main", true, "s"), { wrapper });

                await waitFor(() => expect(client.getQueryData(headerKey)).toStrictEqual({ status }));
            },
        );

        it("marks the cached header as refused when a commits read is rejected with a coded denial", async () => {
            getFiles.mockReset();
            getFiles.mockRejectedValueOnce(Object.assign(new Error("denied"), { code: "FORBIDDEN" }));

            const client = seeded();
            const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children);

            renderHook(() => usePullRequestCommits(address, "a".repeat(40), "main", true, "s"), { wrapper });

            await waitFor(() => expect(client.getQueryData(headerKey)).toStrictEqual({ status: "forbidden" }));
        });

        it("clears a remembered denial when a refetch returns a response equal to the one held before it, though the data keeps its reference", async () => {
            const { rememberPullDenial } = await import("./use-develop");
            const client = new QueryClient();
            const pullKey = ["develop", "user", "pull", address];
            const response = { detail: { baseBranch: "main", title: "kept" }, status: "ok" };
            const owner = "user|octo/hello#7|0";

            await client.fetchQuery({ queryFn: async () => structuredClone(response), queryKey: pullKey, staleTime: 0 });

            const held = client.getQueryCache().find({ exact: true, queryKey: pullKey });
            const before = client.getQueryData(pullKey);

            rememberPullDenial(owner, held?.state.dataUpdateCount ?? 0, "forbidden", held);
            expect(deniedPullOf(owner, held?.state.dataUpdateCount ?? 0, held)).toBe("forbidden");

            // Access is back and the pull request is unchanged: the refetch is equal, and structural sharing hands back the same data object.
            await client.fetchQuery({ queryFn: async () => structuredClone(response), queryKey: pullKey, staleTime: 0 });

            expect(client.getQueryData(pullKey)).toBe(before);
            expect(deniedPullOf(owner, held?.state.dataUpdateCount ?? 0, held)).toBeUndefined();
        });

        it.each([
            ["forbidden", "forbidden"],
            ["not_found", "not_found"],
            ["needs_reconnect", "needs_reconnect"],
            ["not_connected", "not_connected"],
        ])("remembers a %s refusal against the pull request, so a passing failure of the refetch cannot bring its details back", async (status, remembered) => {
            getFiles.mockReset();
            getFiles.mockResolvedValueOnce({ readAs: "user", status });

            const client = seeded();
            const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children);

            renderHook(() => usePullRequestFiles(address, "a".repeat(40), "main", true, "s"), { wrapper });

            await waitFor(() => expect(client.getQueryData(headerKey)).toStrictEqual({ status }));

            const held = client.getQueryCache().find({ exact: true, queryKey: headerKey });
            const grant = renderHook(() => useGrantOf("user")).result.current;

            expect(deniedPullOf(`user|octo/hello#7|${String(grant)}`, held?.state.dataUpdateCount ?? 0, held)).toBe(remembered);
        });

        it("remembers a session that ended against the pull request, so the header cannot show its details again", async () => {
            getFiles.mockReset();
            getFiles.mockRejectedValueOnce(Object.assign(new Error("denied"), { code: "UNAUTHORIZED" }));

            const client = seeded();
            const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children);

            renderHook(() => usePullRequestFiles(address, "a".repeat(40), "main", true, "s"), { wrapper });

            await waitFor(() => expect(client.getQueryData(headerKey)).toStrictEqual({ status: "forbidden" }));

            const held = client.getQueryCache().find({ exact: true, queryKey: headerKey });

            const grant = renderHook(() => useGrantOf("user")).result.current;

            expect(deniedPullOf(`user|octo/hello#7|${String(grant)}`, held?.state.dataUpdateCount ?? 0, held)).toBe("signed_out");
        });
    });

    describe("a refusal and the account whose reads it would evict", () => {
        const headerKey = ["develop", "user", "pull", address];
        const header = { detail: { baseBranch: "main", title: "kept" }, leftOut: { commits: 0, files: 0 }, status: "ok" };

        afterEach(() => {
            session.id = "user";
        });

        it("leaves the header alone when the refusal names another account than the session's", async () => {
            getFiles.mockReset();
            getFiles.mockResolvedValueOnce({ readAs: "outgoing", status: "forbidden" });

            const client = new QueryClient();
            const invalidate = vi.spyOn(client, "invalidateQueries");
            const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children);

            client.setQueryData(headerKey, header);
            renderHook(() => usePullRequestFiles(address, "a".repeat(40), "main", true, "s"), { wrapper });
            await waitFor(() => expect(getFiles).toHaveBeenCalledTimes(1));
            await act(async () => {
                await Promise.resolve();
            });

            expect(client.getQueryData(headerKey)).toStrictEqual(header);
            expect(invalidate).not.toHaveBeenCalledWith({ queryKey: headerKey });
        });

        it.each([
            ["Files", "files"],
            ["Commits", "commits"],
        ] as const)(
            "does not cache %s a refusal answered under the outgoing account, nor evict the incoming account's other comparisons for it",
            async (_name, kind) => {
                getFiles.mockReset();
                // The session already holds the incoming account, but Lunora still answers under the outgoing one.
                getFiles.mockResolvedValueOnce({ readAs: "outgoing", status: "forbidden" });
                session.id = "incoming";

                const client = new QueryClient();
                const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children);
                const otherKey = ["develop", "incoming", kind, address, "b".repeat(40), "main", "s"];
                const otherPages = {
                    pageParams: [1],
                    pages: [kind === "files" ? page("valid.ts") : { commits: [{ sha: "c9" }], hasMore: false, page: 1, status: "ok" }],
                };

                client.setQueryData(otherKey, otherPages);

                const { result } = renderHook(
                    () =>
                        kind === "files"
                            ? usePullRequestFiles(address, "a".repeat(40), "main", true, "s")
                            : usePullRequestCommits(address, "a".repeat(40), "main", true, "s"),
                    { wrapper },
                );

                await waitFor(() => expect(getFiles).toHaveBeenCalledTimes(1));
                await waitFor(() => expect(result.current.isFetching).toBe(false));
                await act(async () => {
                    await Promise.resolve();
                });

                // The refusal is not this account's: it is not cached as its denial, and the valid read of another comparison stays.
                expect(client.getQueryData(otherKey)).toStrictEqual(otherPages);
                expect(client.getQueryData(["develop", "incoming", kind, address, "a".repeat(40), "main", "s"])).toBeUndefined();
                expect(result.current.isError).toBe(true);
                expect((result.current as { denied?: boolean }).denied).not.toBe(true);
            },
        );

        it("ignores a refusal that arrives after the session moved to another account", async () => {
            const slow = deferred<{ status: string }>();

            getFiles.mockReset();
            getFiles.mockReturnValueOnce(slow.promise).mockResolvedValue(page("incoming.ts"));

            const client = new QueryClient();
            const invalidate = vi.spyOn(client, "invalidateQueries");
            const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children);

            client.setQueryData(headerKey, header);

            const { rerender } = renderHook(() => usePullRequestFiles(address, "a".repeat(40), "main", true, "s"), { wrapper });

            await waitFor(() => expect(getFiles).toHaveBeenCalledTimes(1));
            session.id = "incoming";
            rerender();
            await waitFor(() => expect(getFiles).toHaveBeenCalledTimes(2));
            await act(async () => {
                slow.resolve({ status: "forbidden" });
            });

            expect(client.getQueryData(headerKey)).toStrictEqual(header);
            expect(invalidate).not.toHaveBeenCalledWith({ queryKey: headerKey });
        });

        it("evicts the original account's header for a refusal that names it, though the session moved to another account meanwhile", async () => {
            const named = deferred<{ readAs: string; status: string }>();

            getFiles.mockReset();
            getFiles.mockReturnValueOnce(named.promise).mockResolvedValue(page("incoming.ts"));

            const own = new QueryClient();
            const wrapped = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client: own }, children);

            own.setQueryData(headerKey, { detail: { baseBranch: "main", title: "kept" }, leftOut: { commits: 0, files: 0 }, status: "ok" });

            const { rerender: again } = renderHook(() => usePullRequestFiles(address, "a".repeat(40), "main", true, "s"), { wrapper: wrapped });

            await waitFor(() => expect(getFiles).toHaveBeenCalledTimes(1));
            session.id = "incoming";
            again();
            await waitFor(() => expect(getFiles).toHaveBeenCalledTimes(2));
            await act(async () => {
                named.resolve({ readAs: "user", status: "forbidden" });
            });

            // The denial is the original account's: its cached header no longer shows the details, and the incoming account's cache is untouched.
            await waitFor(() => expect(own.getQueryData(headerKey)).toStrictEqual({ status: "forbidden" }));
        });
    });

    it("hides the commits again when access is restored and then denied the same way on the same comparison, and a retry then fails another way", async () => {
        const first = {
            commits: [{ sha: "c1" }],
            comparison: { baseBranch: "main", baseSha: "s", headSha: "a".repeat(40) },
            hasMore: true,
            page: 1,
            status: "ok",
        };

        getFiles.mockReset();
        getFiles
            .mockResolvedValueOnce(first)
            .mockRejectedValueOnce(Object.assign(new Error("denied"), { code: "UNAUTHORIZED" }))
            // Access is back: the list is read again from its loaded pages.
            .mockResolvedValueOnce(first)
            .mockRejectedValueOnce(Object.assign(new Error("denied"), { code: "UNAUTHORIZED" }))
            .mockRejectedValueOnce(new Error("network"));

        const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client: new QueryClient() }, children);
        const { result } = renderHook(() => usePullRequestCommits(address, "a".repeat(40), "main", true, "s"), { wrapper });

        await waitFor(() => expect(result.current.hasNextPage).toBe(true));
        await act(async () => {
            await result.current.fetchNextPage();
        });
        await waitFor(() => expect(result.current.denial).toBe("signed_out"));

        await act(async () => {
            await result.current.refetch();
        });
        await waitFor(() => expect(result.current.denial).toBeUndefined());
        expect(result.current.data?.pages[0]).toMatchObject({ commits: [{ sha: "c1" }] });

        await act(async () => {
            await result.current.fetchNextPage();
        });
        await waitFor(() => expect(result.current.denial).toBe("signed_out"));
        await act(async () => {
            await result.current.refetch();
        });
        await waitFor(() => expect(result.current.error?.message).toBe("network"));

        expect(result.current.denial).toBe("signed_out");
    });

    it("moves the grant only for the accounts a disconnect names: another account's grant, and so its unsaved text, stays", async () => {
        const { rememberPullDenial, pullDenialOf, useDevelopGrant } = await import("./use-develop");
        const { result: other } = renderHook(() => useDevelopGrant("account-b"));
        const { result: named } = renderHook(() => useDevelopGrant("account-a"));
        const otherBefore = other.current;
        const namedBefore = named.current;

        rememberPullDenial("account-b|octo/hello#7|0", 5, "forbidden");
        rememberPullDenial("account-a|octo/hello#7|0", 5, "forbidden");

        act(() => {
            endDevelopGrant(["account-a"]);
        });

        // The named account's grant moved by one epoch; the other account's value is the one it had.
        expect(named.current).toBe(namedBefore + 1);
        expect(other.current).toBe(otherBefore);
        expect(pullDenialOf("account-a|octo/hello#7|0", 1)).toBeUndefined();
        expect(pullDenialOf("account-b|octo/hello#7|0", 1)).toBe("forbidden");
    });

    it("keeps a recorded denial when a newer response does not authorize the read (a rate limit or host error), and clears it for a successful read", async () => {
        const { rememberPullDenial, pullDenialOf } = await import("./use-develop");
        const owner = "account-c|octo/hello#7|0";

        rememberPullDenial(owner, 2, "forbidden");

        expect(pullDenialOf(owner, 3, undefined, false)).toBe("forbidden");
        expect(pullDenialOf(owner, 3, undefined, true)).toBeUndefined();
    });

    it("does not bring a denial back after a successful read ended it, when a later refresh is rate limited or fails", async () => {
        const { rememberPullDenial, pullDenialOf } = await import("./use-develop");
        const owner = "account-d|octo/hello#7|0";

        rememberPullDenial(owner, 2, "needs_reconnect");

        // Access is back and a read answered: the denial ends.
        expect(pullDenialOf(owner, 3, undefined, true)).toBeUndefined();
        // A later refresh that does not authorize the read says nothing about access: the old denial stays gone.
        expect(pullDenialOf(owner, 4, undefined, false)).toBeUndefined();
        expect(pullDenialOf(owner, 3, undefined, false)).toBeUndefined();
    });

    it("moves the grant of the accounts another tab names, when this tab holds reads of theirs, and no other", async () => {
        const { usePullRequest, useDevelopGrant } = await import("./use-develop");
        const client = new QueryClient();
        const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children);

        renderHook(() => usePullRequest(undefined), { wrapper });
        client.setQueryData(["develop", "account-c", "pull", address], { status: "ok" });

        const { result: named } = renderHook(() => useDevelopGrant("account-c"));
        const { result: other } = renderHook(() => useDevelopGrant("account-d"));
        const namedBefore = named.current;
        const otherBefore = other.current;
        const channel = new BroadcastChannel("neore-develop-grant");

        act(() => {
            channel.postMessage({ accounts: ["account-c"], from: "another-tab" });
        });
        await waitFor(() => expect(named.current).toBe(namedBefore + 1));

        expect(other.current).toBe(otherBefore);
        channel.close();
    });

    it("moves the grant of an account another tab names even when this tab holds no read of it, so a paused submit sees the change", async () => {
        const { isGrantCurrent, useDevelopGrant } = await import("./use-develop");
        const { result } = renderHook(() => useDevelopGrant("account-no-reads"));
        const before = result.current;
        const other = new BroadcastChannel("neore-develop-grant");

        expect(isGrantCurrent("account-no-reads", before)).toBe(true);

        act(() => {
            other.postMessage({ accounts: ["account-no-reads"], from: "another-tab" });
        });
        await waitFor(() => expect(result.current).toBe(before + 1));

        // A submit confirmed under the earlier grant is no longer under the session's.
        expect(isGrantCurrent("account-no-reads", before)).toBe(false);
        other.close();
    });

    it("drops what this tab keeps of the grant when another tab ends it", async () => {
        const { useDevelopGrant } = await import("./use-develop");
        const { result } = renderHook(() => useDevelopGrant());
        const { result: account } = renderHook(() => useDevelopGrant("account-e"));
        const before = result.current;
        const accountBefore = account.current;
        const other = new BroadcastChannel("neore-develop-grant");

        act(() => {
            other.postMessage({ from: "another-tab" });
        });
        // The grant that ended for everyone moved by one epoch, for the unscoped read and for any account's.
        await waitFor(() => expect(result.current).toBe(before + 1));
        expect(account.current).toBe(accountBefore + 1);
        other.close();
    });

    it("drops what the files read cached under a key when a page reported another comparison than the key names, once the key is left", async () => {
        getFiles.mockReset();
        getFiles.mockResolvedValueOnce({ ...page("other.ts"), comparison: { baseBranch: "main", baseSha: "s", headSha: "z".repeat(40) } });

        const client = new QueryClient();
        const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children);
        const { result, unmount } = renderHook(() => usePullRequestFiles(address, "a".repeat(40), "main", true, "s"), { wrapper });

        await waitFor(() => expect(result.current.loadedHeadSha).toBe("z".repeat(40)));

        const key = ["develop", "user", "files", address, "a".repeat(40), "main", "s"];

        expect(client.getQueryData(key)).toBeDefined();

        unmount();

        // The list for the key was another comparison's: it is not there to be served when the pull request comes back to the key.
        expect(client.getQueryData(key)).toBeUndefined();
    });

    it("purges what a client cached of Develop when another tab ends the grant while no view is mounted, so a remount does not show it", async () => {
        const { usePullRequest } = await import("./use-develop");
        const client = new QueryClient();
        const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children);
        const view = renderHook(() => usePullRequest(undefined), { wrapper });

        client.setQueryData(["develop", "user", "pull", address], { status: "ok" });
        view.unmount();

        const other = new BroadcastChannel("neore-develop-grant");

        act(() => {
            other.postMessage({ from: "another-tab" });
        });
        await waitFor(() => expect(client.getQueryData(["develop", "user", "pull", address])).toBeUndefined());
        other.close();
    });

    it("asks once more for a list the host reported at another comparison, so a pull request that went back to the key's own is current again", async () => {
        getFiles.mockReset();
        getFiles
            .mockResolvedValueOnce({ ...page("other.ts"), comparison: { baseBranch: "main", baseSha: "s", headSha: "z".repeat(40) } })
            .mockResolvedValueOnce({ ...page("own.ts"), comparison: { baseBranch: "main", baseSha: "s", headSha: "a".repeat(40) } });

        const { result } = mountOnHeadA(new QueryClient());

        await waitFor(() => expect(getFiles).toHaveBeenCalledTimes(2));
        await waitFor(() => expect(result.current.data?.pages[0]).toMatchObject({ headSha: "a".repeat(40) }));

        expect(result.current.loadedHeadSha).toBe("a".repeat(40));
        expect(result.current.data?.pages[0]).toMatchObject({ files: [{ path: "own.ts" }] });
    });

    it("asks only once, so a pull request that stays at the other comparison is left to the header", async () => {
        getFiles.mockReset();
        getFiles.mockResolvedValue({ ...page("other.ts"), comparison: { baseBranch: "main", baseSha: "s", headSha: "z".repeat(40) } });

        const { result } = mountOnHeadA(new QueryClient());

        await waitFor(() => expect(getFiles).toHaveBeenCalledTimes(2));
        await act(async () => {
            await Promise.resolve();
        });

        expect(getFiles).toHaveBeenCalledTimes(2);
        expect(result.current.loadedHeadSha).toBe("z".repeat(40));
    });

    it("shows no inbox rows once the grant they were read under ends for the account, whatever else is mounted", async () => {
        getFiles.mockReset();
        getFiles
            .mockResolvedValueOnce({ hasMore: false, items: [{ title: "Private change" }], page: 1, status: "ok" })
            .mockResolvedValue({ status: "not_connected" });

        const client = new QueryClient();
        const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children);
        const { result } = renderHook(() => useInbox("mine"), { wrapper });

        await waitFor(() => expect(result.current.data?.pages[0]).toMatchObject({ items: [{ title: "Private change" }] }));

        // What the connector disconnect does: the cached reads go, and the grant ends.
        act(() => {
            endDevelopGrant(["user"]);
            client.removeQueries({ queryKey: ["develop", "user"] });
        });
        await waitFor(() => expect(result.current.data?.pages[0]).not.toMatchObject({ items: [{ title: "Private change" }] }));
    });

    it("asks again for a list at another comparison after an earlier ask was answered, and offers Try again once the ask did not help", async () => {
        const other = { ...page("other.ts"), comparison: { baseBranch: "main", baseSha: "s", headSha: "z".repeat(40) } };
        const own = { ...page("own.ts"), comparison: { baseBranch: "main", baseSha: "s", headSha: "a".repeat(40) } };

        getFiles.mockReset();
        getFiles.mockResolvedValueOnce(other).mockResolvedValueOnce(own);

        const { result } = mountOnHeadA(new QueryClient());

        await waitFor(() => expect(result.current.data?.pages[0]).toMatchObject({ headSha: "a".repeat(40) }));
        expect(getFiles).toHaveBeenCalledTimes(2);
        expect(result.current.stuckOnOther).toBe(false);

        // A later refresh of the same key is answered at another comparison again: it is asked for once more, not left on the wrong patch.
        getFiles.mockResolvedValueOnce(other).mockResolvedValueOnce(other);
        await act(async () => {
            await result.current.refetch();
        });
        await waitFor(() => expect(getFiles).toHaveBeenCalledTimes(4));
        await waitFor(() => expect(result.current.stuckOnOther).toBe(true));

        // Try again reads from page one, and ends the stuck state once the list is the key's own.
        getFiles.mockResolvedValueOnce(own);
        await act(async () => {
            await result.current.retry();
        });
        await waitFor(() => expect(result.current.data?.pages[0]).toMatchObject({ headSha: "a".repeat(40) }));

        expect(result.current.stuckOnOther).toBe(false);
    });

    it("drops the cached host read of a client that only opened the setup checklist when another tab ends the grant", async () => {
        const { createLunoraActionQueryOptions } = await import("@/lib/lunora/crpc");
        const { useDevelopHost } = await import("./use-develop");

        vi.mocked(createLunoraActionQueryOptions).mockReturnValue({
            queryFn: async () => {
                return { status: "not_connected" };
            },
        } as never);

        const client = new QueryClient();
        const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children);

        client.setQueryData(["develop", "user", "host"], { status: "connected" });

        const { result } = renderHook(() => useDevelopHost(), { wrapper });

        expect(result.current.data).toMatchObject({ status: "connected" });

        const other = new BroadcastChannel("neore-develop-grant");

        act(() => {
            other.postMessage({ from: "another-tab" });
        });
        await waitFor(() => expect(result.current.data).toMatchObject({ status: "not_connected" }));
        other.close();
        vi.mocked(createLunoraActionQueryOptions).mockReset();
    });

    it("drops the cached pull request status of a chat that never opened Develop when another tab ends the grant", async () => {
        const { createLunoraActionQueryOptions } = await import("@/lib/lunora/crpc");

        vi.mocked(createLunoraActionQueryOptions).mockReturnValue({
            queryFn: async () => {
                return { status: "not_connected" };
            },
        } as never);

        const client = new QueryClient();
        const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children);

        client.setQueryData(["develop", "user", "status", address, undefined], { failingChecks: ["private check"], status: "ok" });

        const { result } = renderHook(() => usePullRequestStatus(address), { wrapper });

        expect(result.current.data).toMatchObject({ failingChecks: ["private check"] });

        const other = new BroadcastChannel("neore-develop-grant");

        act(() => {
            other.postMessage({ from: "another-tab" });
        });
        await waitFor(() => expect(result.current.data).toMatchObject({ status: "not_connected" }));
        expect(result.current.data).not.toHaveProperty("failingChecks");
        other.close();
        vi.mocked(createLunoraActionQueryOptions).mockReset();
    });

    it("does not ask for the pull request header again when an obsolete commits read, for a base commit the header has left, is answered with a host error", async () => {
        const late = deferred<{ status: "host_error" }>();

        getFiles.mockReset();
        getFiles.mockReturnValueOnce(late.promise);

        const client = new QueryClient();
        const invalidate = vi.spyOn(client, "invalidateQueries");
        const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children);

        renderHook(() => usePullRequestCommits(address, "a".repeat(40), "main", true, "s"), { wrapper });
        await waitFor(() => expect(getFiles).toHaveBeenCalledTimes(1));
        // The base branch advanced with the head and the branch name unchanged: the header names another base commit.
        client.setQueryData(["develop", "user", "pull", address], { detail: { baseBranch: "main", baseSha: "t", headSha: "a".repeat(40) }, status: "ok" });
        await act(async () => {
            late.resolve({ status: "host_error" });
            await Promise.resolve();
        });

        expect(invalidate).not.toHaveBeenCalledWith({ queryKey: ["develop", "user", "pull", address] });
    });

    it("reads the files again from page one on Try again when page two is refused after page one was read at another comparison", async () => {
        const other = { ...page("other.ts"), comparison: { baseBranch: "main", baseSha: "s", headSha: "z".repeat(40) }, hasMore: true };
        const own = { ...page("own.ts"), comparison: { baseBranch: "main", baseSha: "s", headSha: "a".repeat(40) } };

        getFiles.mockReset();
        // Page one comes from another comparison; the host is back at the header's by page two and refuses the one page two is held to.
        getFiles.mockResolvedValueOnce(other).mockResolvedValueOnce({ status: "host_error" }).mockResolvedValueOnce(own);

        const { result } = mountOnHeadA(new QueryClient());

        await waitFor(() => expect(result.current.hasNextPage).toBe(true));
        await act(async () => {
            await result.current.fetchNextPage();
        });
        await waitFor(() => expect(result.current.failure).toBe("host_error"));

        await act(async () => {
            await result.current.retry();
        });
        await waitFor(() => expect(result.current.data?.pages[0]).toMatchObject({ headSha: "a".repeat(40) }));

        expect(getFiles).toHaveBeenCalledTimes(3);
        expect(getFiles.mock.calls[2]?.[0]).toMatchObject({ page: 1 });
        expect(getFiles.mock.calls[2]?.[0]).not.toHaveProperty("expected");
        expect(result.current.data?.pages).toHaveLength(1);
    });

    it("shows the restored commits when access comes back in a response stamped with the very time of the one held at the denial", async () => {
        const now = vi.spyOn(Date, "now").mockReturnValue(1_700_000_000_000);
        const first = {
            commits: [{ sha: "c1" }],
            comparison: { baseBranch: "main", baseSha: "s", headSha: "a".repeat(40) },
            hasMore: true,
            page: 1,
            status: "ok",
        };

        try {
            getFiles.mockReset();
            getFiles
                .mockResolvedValueOnce(first)
                .mockRejectedValueOnce(Object.assign(new Error("denied"), { code: "UNAUTHORIZED" }))
                // Access is back; the clock has not moved.
                .mockResolvedValueOnce(first);

            const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client: new QueryClient() }, children);
            const { result } = renderHook(() => usePullRequestCommits(address, "a".repeat(40), "main", true, "s"), { wrapper });

            await waitFor(() => expect(result.current.hasNextPage).toBe(true));
            await act(async () => {
                await result.current.fetchNextPage();
            });
            await waitFor(() => expect(result.current.denial).toBe("signed_out"));
            await act(async () => {
                await result.current.refetch();
            });
            await waitFor(() => expect(result.current.denial).toBeUndefined());

            expect(result.current.data?.pages[0]).toMatchObject({ commits: [{ sha: "c1" }] });
        } finally {
            now.mockRestore();
        }
    });

    it("shows none of the commits cached under a key whose refresh found another comparison, and lists them only once a read at the key's comparison succeeds", async () => {
        const own = { baseBranch: "main", baseSha: "s", headSha: "a".repeat(40) };
        const moved = { ...own, headSha: "f".repeat(40) };

        getFiles.mockReset();
        getFiles
            .mockResolvedValueOnce({ commits: [{ sha: "c1" }], comparison: own, hasMore: false, page: 1, status: "ok" })
            .mockResolvedValueOnce({ commits: [{ sha: "c9" }], comparison: moved, hasMore: false, page: 1, status: "ok" })
            .mockResolvedValueOnce({ commits: [{ sha: "c2" }], comparison: own, hasMore: false, page: 1, status: "ok" });

        const client = new QueryClient();
        const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children);
        const { result } = renderHook(() => usePullRequestCommits(address, "a".repeat(40), "main", true, "s"), { wrapper });

        await waitFor(() => expect(result.current.data?.pages[0]).toMatchObject({ commits: [{ sha: "c1" }] }));

        // The refresh finds the host at another comparison: the header is read again, the retained rows are the old comparison's.
        await act(async () => {
            await result.current.refetch();
        });
        await waitFor(() => expect(result.current.isError).toBe(true));

        expect(result.current.data).toBeUndefined();

        // A read at the key's own comparison brings its commits back.
        await act(async () => {
            await result.current.refetch();
        });
        await waitFor(() => expect(result.current.data?.pages[0]).toMatchObject({ commits: [{ sha: "c2" }] }));
        expect(result.current.isError).toBe(false);
    });

    it("keeps the superseded commits hidden when the next refresh fails some other way, instead of bringing the old rows back beside the error", async () => {
        const own = { baseBranch: "main", baseSha: "s", headSha: "a".repeat(40) };

        getFiles.mockReset();
        getFiles
            .mockResolvedValueOnce({ commits: [{ sha: "c1" }], comparison: own, hasMore: false, page: 1, status: "ok" })
            .mockResolvedValueOnce({ commits: [{ sha: "c9" }], comparison: { ...own, headSha: "f".repeat(40) }, hasMore: false, page: 1, status: "ok" })
            .mockRejectedValueOnce(new Error("network"));

        const client = new QueryClient();
        const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children);
        const { result } = renderHook(() => usePullRequestCommits(address, "a".repeat(40), "main", true, "s"), { wrapper });

        await waitFor(() => expect(result.current.data?.pages[0]).toMatchObject({ commits: [{ sha: "c1" }] }));
        await act(async () => {
            await result.current.refetch();
        });
        await waitFor(() => expect(result.current.isError).toBe(true));
        await act(async () => {
            await result.current.refetch();
        });
        await waitFor(() => expect(result.current.error?.message).toBe("network"));

        expect(result.current.data).toBeUndefined();
    });

    it("does not serve the superseded commits when the pull request comes back to the key after the view left it in that state", async () => {
        const own = { baseBranch: "main", baseSha: "s", headSha: "a".repeat(40) };

        getFiles.mockReset();
        getFiles
            .mockResolvedValueOnce({ commits: [{ sha: "c1" }], comparison: own, hasMore: false, page: 1, status: "ok" })
            .mockResolvedValueOnce({ commits: [{ sha: "c9" }], comparison: { ...own, headSha: "f".repeat(40) }, hasMore: false, page: 1, status: "ok" });

        const client = new QueryClient();
        const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children);
        const { result, unmount } = renderHook(() => usePullRequestCommits(address, "a".repeat(40), "main", true, "s"), { wrapper });

        await waitFor(() => expect(result.current.data?.pages[0]).toMatchObject({ commits: [{ sha: "c1" }] }));
        await act(async () => {
            await result.current.refetch();
        });
        await waitFor(() => expect(result.current.isError).toBe(true));
        unmount();

        expect(client.getQueryData(["develop", "user", "commits", address, "a".repeat(40), "main", "s"])).toBeUndefined();
    });

    it("does not show the superseded commits when the mismatch is found after the tab was left and the tab is opened again with the header on the old comparison", async () => {
        const own = { baseBranch: "main", baseSha: "s", headSha: "a".repeat(40) };
        const late = deferred<{ commits: { sha: string }[]; comparison: typeof own; hasMore: boolean; page: number; status: "ok" }>();

        getFiles.mockReset();
        getFiles
            .mockResolvedValueOnce({ commits: [{ sha: "c1" }], comparison: own, hasMore: false, page: 1, status: "ok" })
            .mockReturnValueOnce(late.promise)
            .mockRejectedValueOnce(new Error("network"));

        const client = new QueryClient();
        const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children);
        const { result: firstResult, unmount: leave } = renderHook(() => usePullRequestCommits(address, "a".repeat(40), "main", true, "s"), { wrapper });

        await waitFor(() => expect(firstResult.current.data?.pages[0]).toMatchObject({ commits: [{ sha: "c1" }] }));

        // A refresh starts and the reviewer leaves Commits before it answers: no view is mounted when it finds the host at another comparison.
        act(() => {
            void firstResult.current.refetch();
        });
        await waitFor(() => expect(getFiles).toHaveBeenCalledTimes(2));
        leave();
        await act(async () => {
            late.resolve({ commits: [{ sha: "c9" }], comparison: { ...own, headSha: "f".repeat(40) }, hasMore: false, page: 1, status: "ok" });
            await Promise.resolve();
        });

        // Back on the tab, the header still names the old comparison and the next read fails: the superseded rows are not shown.
        const { result: againResult } = renderHook(() => usePullRequestCommits(address, "a".repeat(40), "main", true, "s"), { wrapper });

        expect(againResult.current.data).toBeUndefined();
        await waitFor(() => expect(againResult.current.error?.message).toBe("network"));

        expect(againResult.current.data).toBeUndefined();
    });

    it("does not show a list read at another revision that landed after Files was left, when Files is reopened", async () => {
        const own = { baseBranch: "main", baseSha: "s", headSha: "a".repeat(40) };
        const late = deferred<ReturnType<typeof page> & { comparison: typeof own }>();

        getFiles.mockReset();
        getFiles.mockReturnValueOnce(late.promise).mockResolvedValueOnce(page("fresh.ts"));

        const client = new QueryClient();
        const { unmount: leave } = mountOnHeadA(client);

        await waitFor(() => expect(getFiles).toHaveBeenCalledTimes(1));
        leave();
        await act(async () => {
            late.resolve({ ...page("other.ts"), comparison: { ...own, headSha: "f".repeat(40) } });
            await Promise.resolve();
        });

        const { result } = mountOnHeadA(client);

        expect(result.current.data?.pages[0]).toBeUndefined();
        await waitFor(() => expect(result.current.data?.pages[0]).toMatchObject({ files: [{ path: "fresh.ts" }] }));
    });

    it("forgets a file denial of an account a disconnect names in another tab even when this tab holds no query of it, so reopening Files shows none", async () => {
        // An account no other test uses, so no client of an earlier test holds a query of it and the broadcast finds none here.
        session.id = "account-no-queries";

        try {
            getFiles.mockReset();
            getFiles.mockResolvedValueOnce({ status: "forbidden" });

            // The denial is recorded while Files is mounted, then the tab leaves it and every query is garbage-collected.
            const client = new QueryClient();
            const { result: firstResult, unmount: leave } = mountOnHeadA(client);

            await waitFor(() => expect(firstResult.current.denied).toBe(true));
            leave();
            client.clear();

            const { result: reopenedResult, unmount: leaveAgain } = mountOnHeadA(new QueryClient());

            // The remembered denial stands for a reopened Files.
            expect(reopenedResult.current.denied).toBe(true);
            leaveAgain();

            const other = new BroadcastChannel("neore-develop-grant");

            // Another tab disconnects the account: this tab holds no query of it, and the denial still goes.
            act(() => {
                other.postMessage({ accounts: ["account-no-queries"], from: "another-tab" });
            });
            other.close();

            getFiles.mockResolvedValue(page("fresh.ts"));

            // The message is delivered on a later task: look at the stored denial without reading (a view that is not enabled asks
            // nothing, so it cannot clear the denial itself) until the message has removed it.
            const probeClient = new QueryClient();
            const probeWrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client: probeClient }, children);

            // Not `waitFor` of the testing library: it re-runs on every DOM change, and mounting the probe is one.
            await vi.waitFor(() => {
                const { result: probed, unmount: closeProbe } = renderHook(() => usePullRequestFiles(address, "a".repeat(40), "main", false), {
                    wrapper: probeWrapper,
                });
                const stillDenied = probed.current.denied;

                closeProbe();
                expect(stillDenied).toBe(false);
            });

            const { result } = mountOnHeadA(new QueryClient());

            expect(result.current.denied).toBe(false);
            await waitFor(() => expect(result.current.data?.pages[0]).toMatchObject({ files: [{ path: "fresh.ts" }] }));
        } finally {
            session.id = "user";
        }
    });
});
