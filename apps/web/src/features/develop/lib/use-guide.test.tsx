import { act, renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => {
    return {
        client: {} as Record<string, unknown>,
        // What the cache holds after a read: the pull request's head and each query's status.
        data: undefined as unknown,
        invalidateQueries: vi.fn(),
        status: undefined as string | undefined,
        // When the pull request header last got an answer.
        updatedAt: Number.MAX_SAFE_INTEGER,
    };
});

vi.mock("@tanstack/react-query", () => {
    return {
        skipToken: Symbol("skip"),
        useMutation: vi.fn(),
        useQuery: vi.fn(),
        useQueryClient: () => state.client,
    };
});

vi.mock("@/lib/lunora/crpc", () => {
    return {
        useAction: () => vi.fn(),
        useCRPC: () => {
            return {};
        },
    };
});

vi.mock("./use-develop", () => {
    return {
        DEVELOP_QUERY_ROOT: "develop",
        commitsQueryKey: (userId: string, address: unknown, headSha: string, baseBranch: string, baseSha = "") => [
            "develop",
            userId,
            "commits",
            address,
            headSha,
            baseBranch,
            baseSha,
        ],
        filesQueryKey: (userId: string, address: unknown, headSha: string, baseBranch: string, baseSha = "") => [
            "develop",
            userId,
            "files",
            address,
            headSha,
            baseBranch,
            baseSha,
        ],
        useDevelopUser: () => "user-a",
    };
});

const { useRefreshPullForOtherGuideHead } = await import("./use-guide");

const address = { number: 1, repository: "a/b" };

/** Lets every promise already queued settle, without a timer. */
const drain = async () => {
    for (let turn = 0; turn < 20; turn += 1) {
        await Promise.resolve();
    }
};

describe("useRefreshPullForOtherGuideHead", () => {
    beforeEach(() => {
        state.invalidateQueries = vi.fn(async () => {});
        state.data = { detail: { headSha: "newer" }, status: "ok" };
        state.status = "success";
        state.updatedAt = Number.MAX_SAFE_INTEGER;
        // A new client per test, as in a new session: the record of refreshed heads belongs to it.
        state.client = {
            getQueryData: () => state.data,
            getQueryState: () => {
                return { dataUpdatedAt: state.updatedAt, errorUpdatedAt: Number.MAX_SAFE_INTEGER, status: state.status };
            },
            invalidateQueries: state.invalidateQueries,
        };
    });

    const settle = async () => {
        await act(async () => {
            await drain();
        });
    };

    it("reads the pull request again once per guide head that is not the page's", () => {
        const { rerender } = renderHook(({ guide }: { guide: string | undefined }) => useRefreshPullForOtherGuideHead(address, guide, "page", "main"), {
            initialProps: { guide: "newer" as string | undefined },
        });

        rerender({ guide: "newer" });

        expect(state.invalidateQueries).toHaveBeenCalledTimes(3);
        expect(state.invalidateQueries).toHaveBeenCalledWith({ queryKey: ["develop", "user-a", "pull", address] });

        rerender({ guide: "other" });

        expect(state.invalidateQueries).toHaveBeenCalledTimes(6);
    });

    it("reads the pull request, files and commits again when it is retargeted with the guide's head and the page's head unchanged", async () => {
        const { rerender } = renderHook(({ base }: { base: string }) => useRefreshPullForOtherGuideHead(address, "newer", "page", base), {
            initialProps: { base: "main" },
        });

        await settle();
        expect(state.invalidateQueries).toHaveBeenCalledTimes(3);

        rerender({ base: "release" });

        expect(state.invalidateQueries).toHaveBeenCalledTimes(6);
    });

    it("does not read again for the base a refresh confirmed when the page then follows the retarget", async () => {
        state.data = { detail: { baseBranch: "release", headSha: "newer" }, status: "ok" };

        const { rerender } = renderHook(({ base }: { base: string }) => useRefreshPullForOtherGuideHead(address, "newer", "page", base), {
            initialProps: { base: "main" },
        });

        await settle();
        expect(state.invalidateQueries).toHaveBeenCalledTimes(3);

        rerender({ base: "release" });
        await settle();

        expect(state.invalidateQueries).toHaveBeenCalledTimes(3);
    });

    it("reads the files and commits again with the pull request, so the diff shown is the head acted on", () => {
        renderHook(() => useRefreshPullForOtherGuideHead(address, "newer", "page", "main"));

        expect(state.invalidateQueries.mock.calls.map(([options]) => (options as { queryKey: string[] }).queryKey[2])).toStrictEqual([
            "pull",
            "files",
            "commits",
        ]);
    });

    it("judges a failed files read by the entry for the head the page is on, which is keyed by that head", async () => {
        const read: unknown[] = [];

        state.client.getQueryState = (queryKey: unknown) => {
            read.push(queryKey);

            // Only the five-part key (with the page's head) holds the failure; the shorter one matches nothing.
            return { errorUpdatedAt: Number.MAX_SAFE_INTEGER, status: (queryKey as unknown[]).length === 7 ? "error" : "success" };
        };

        const view = renderHook(() => useRefreshPullForOtherGuideHead(address, "newer", "page", "main"));

        await settle();
        view.unmount();
        renderHook(() => useRefreshPullForOtherGuideHead(address, "newer", "page", "main"));

        // The revision the refreshed pull request names, not the page's, which is updated only after a render.
        expect(read).toContainEqual(["develop", "user-a", "files", address, "newer", "main", ""]);
        // The failure was seen, so the next visit reads again.
        expect(state.invalidateQueries).toHaveBeenCalledTimes(6);
    });

    it("refreshes another pull request that has the same guide head", () => {
        const other = { number: 2, repository: "a/b" };
        const { rerender } = renderHook(({ at }: { at: typeof address }) => useRefreshPullForOtherGuideHead(at, "newer", "page", "main"), {
            initialProps: { at: address },
        });

        rerender({ at: other });

        expect(state.invalidateQueries).toHaveBeenCalledWith({ queryKey: ["develop", "user-a", "pull", other] });
        expect(state.invalidateQueries).toHaveBeenCalledTimes(6);
    });

    it("does not read the pull request again when the tab is left and opened on the same stale guide", async () => {
        const { unmount } = renderHook(() => useRefreshPullForOtherGuideHead(address, "newer", "page", "main"));

        expect(state.invalidateQueries).toHaveBeenCalledTimes(3);

        await settle();
        unmount();
        renderHook(() => useRefreshPullForOtherGuideHead(address, "newer", "page", "main"));

        expect(state.invalidateQueries).toHaveBeenCalledTimes(3);

        // A new head still refreshes.
        renderHook(() => useRefreshPullForOtherGuideHead(address, "newest", "page", "main"));

        expect(state.invalidateQueries).toHaveBeenCalledTimes(6);
    });

    it("tries again on a later visit when the read failed", async () => {
        state.status = "error";

        const view = renderHook(() => useRefreshPullForOtherGuideHead(address, "newer", "page", "main"));

        await settle();
        view.unmount();
        renderHook(() => useRefreshPullForOtherGuideHead(address, "newer", "page", "main"));

        expect(state.invalidateQueries).toHaveBeenCalledTimes(6);
    });

    it("does not read again for an error of the files of a head the page has left while the read ran", async () => {
        const releases: (() => void)[] = [];
        const release = { current: () => releases.forEach((resolve) => resolve()) };

        state.invalidateQueries = vi.fn(
            async () =>
                await new Promise<void>((resolve) => {
                    releases.push(resolve);
                }),
        );
        state.client.invalidateQueries = state.invalidateQueries;
        // Only the files of the first head failed; the page has moved on to another head by the time the read ends.
        state.client.getQueryState = (queryKey: unknown[]) => {
            return {
                dataUpdatedAt: Number.MAX_SAFE_INTEGER,
                errorUpdatedAt: Number.MAX_SAFE_INTEGER,
                status: queryKey[2] === "files" && queryKey[4] === "page" ? "error" : "success",
            };
        };

        const view = renderHook(({ head }: { head: string }) => useRefreshPullForOtherGuideHead(address, "newer", head, "main"), {
            initialProps: { head: "page" },
        });

        view.rerender({ head: "pushed" });
        await act(async () => {
            release.current();
            await drain();
        });
        view.unmount();
        renderHook(() => useRefreshPullForOtherGuideHead(address, "newer", "pushed", "main"));

        // Three reads, once: the old head's error is not the current revision's, so the head counts as refreshed.
        expect(state.invalidateQueries).toHaveBeenCalledTimes(3);
    });

    it("judges the revision the refreshed pull request names, not the page's older one, so a failure for it is not missed", async () => {
        state.data = { detail: { baseBranch: "release", headSha: "newer" }, status: "ok" };
        state.client.getQueryState = (queryKey: unknown[]) => {
            return {
                dataUpdatedAt: Number.MAX_SAFE_INTEGER,
                errorUpdatedAt: Number.MAX_SAFE_INTEGER,
                status: queryKey[2] === "files" && queryKey[4] === "newer" && queryKey[5] === "release" ? "error" : "success",
            };
        };

        const view = renderHook(() => useRefreshPullForOtherGuideHead(address, "newer", "page", "main"));

        await settle();
        view.unmount();
        renderHook(() => useRefreshPullForOtherGuideHead(address, "newer", "page", "main"));

        // The failure of the new comparison's files was seen, so the next visit reads again.
        expect(state.invalidateQueries).toHaveBeenCalledTimes(6);
    });

    it("does not count an error left by an earlier visit to a tab this refresh did not read again as a failed refresh", async () => {
        // Inactive queries are not refetched by an invalidation, so the files error below is from long before this refresh started.
        state.client.getQueryState = (queryKey: unknown[]) => {
            return { dataUpdatedAt: Number.MAX_SAFE_INTEGER, errorUpdatedAt: 1, status: queryKey[2] === "files" ? "error" : "success" };
        };

        const view = renderHook(() => useRefreshPullForOtherGuideHead(address, "newer", "page", "main"));

        await settle();
        view.unmount();
        renderHook(() => useRefreshPullForOtherGuideHead(address, "newer", "page", "main"));

        expect(state.invalidateQueries).toHaveBeenCalledTimes(3);
    });

    it("counts a failed files read as a failure when the refreshed pull request names a base commit that is in the files key", async () => {
        state.data = { detail: { baseBranch: "main", baseSha: "bs", headSha: "newer" }, status: "ok" };
        state.client.getQueryState = (queryKey: unknown[]) => {
            return { errorUpdatedAt: Number.MAX_SAFE_INTEGER, status: queryKey[2] === "files" && queryKey[6] === "bs" ? "error" : "success" };
        };

        const view = renderHook(() => useRefreshPullForOtherGuideHead(address, "newer", "page", "main"));

        await settle();
        view.unmount();
        renderHook(() => useRefreshPullForOtherGuideHead(address, "newer", "page", "main"));

        expect(state.invalidateQueries).toHaveBeenCalledTimes(6);
    });

    it("tries again on a later visit when the header read paused without an answer, though a cached pull request names a head", async () => {
        // The cached pull request was answered long before this read began: the refetch paused (offline) and left it as it was.
        state.updatedAt = 0;

        const view = renderHook(() => useRefreshPullForOtherGuideHead(address, "newer", "page", "main"));

        await settle();
        view.unmount();
        renderHook(() => useRefreshPullForOtherGuideHead(address, "newer", "page", "main"));

        expect(state.invalidateQueries).toHaveBeenCalledTimes(6);
    });

    it("tries again when the pull request's head is still unknown after the read", async () => {
        state.data = undefined;

        const view = renderHook(() => useRefreshPullForOtherGuideHead(address, "newer", "page", "main"));

        await settle();
        view.unmount();
        renderHook(() => useRefreshPullForOtherGuideHead(address, "newer", "page", "main"));

        expect(state.invalidateQueries).toHaveBeenCalledTimes(6);
    });

    it("stops after three failed attempts", async () => {
        state.status = "error";

        for (let visit = 0; visit < 5; visit += 1) {
            const { unmount } = renderHook(() => useRefreshPullForOtherGuideHead(address, "newer", "page", "main"));

            await settle();
            unmount();
        }

        expect(state.invalidateQueries).toHaveBeenCalledTimes(9);
    });

    it("does not start a second read while one is running", () => {
        const { rerender } = renderHook(({ page }: { page: string }) => useRefreshPullForOtherGuideHead(address, "newer", page, "main"), {
            initialProps: { page: "page" },
        });

        rerender({ page: "page2" });

        expect(state.invalidateQueries).toHaveBeenCalledTimes(3);
    });

    it("does nothing for a guide of the page's head or no guide", () => {
        renderHook(() => useRefreshPullForOtherGuideHead(address, "page", "page", "main"));
        renderHook(() => useRefreshPullForOtherGuideHead(address, undefined, "page", "main"));

        expect(state.invalidateQueries).not.toHaveBeenCalled();
    });
});
