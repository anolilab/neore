// @vitest-environment jsdom
/** A skip lasts until the end of the day it was pressed on, whatever the list's own clock (moved on once a minute) says. */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { createElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

const { saveSkip } = vi.hoisted(() => {
    return { saveSkip: vi.fn() };
});

vi.mock("@neore/backend/api", () => {
    return { api: new Proxy({}, { get: () => new Proxy({}, { get: () => "ref" }) }) };
});
vi.mock("@neore/backend/source-control/capabilities", () => {
    return { isHostCapabilityAvailable: () => false };
});
vi.mock("@/lib/lunora/crpc", () => {
    const queue = {
        getSkips: {
            queryKey: () => ["skips"],
            queryOptions: () => {
                return { queryFn: async () => [], queryKey: ["skips"] };
            },
        },
        skipPullRequest: {
            mutationOptions: () => {
                return { mutationFn: saveSkip };
            },
        },
        unskipPullRequest: {
            mutationOptions: () => {
                return { mutationFn: vi.fn() };
            },
        },
    };

    return {
        useAction: () => vi.fn(),
        useCRPC: () => {
            return { source_control: { queue_functions: queue } };
        },
    };
});
vi.mock("./use-develop", () => {
    return {
        DEVELOP_QUERY_ROOT: "develop",
        READ: { retry: false },
        useDevelopUser: () => "u",
        useInbox: () => {
            return {
                data: { pages: [] },
                fetchNextPage: vi.fn(),
                hasNextPage: false,
                isError: false,
                isFetching: false,
                isFetchingNextPage: false,
                isPending: false,
            };
        },
    };
});

const { useReviewQueue } = await import("./use-queue");

describe("useReviewQueue: skipping until tomorrow", () => {
    afterEach(() => {
        vi.useRealTimers();
    });

    it("ends the skip at the end of the day of the press, although the list's clock is a minute old", async () => {
        // The list's clock was set at 23:30 and has not ticked since; the press is past midnight.
        vi.useFakeTimers({ now: new Date(2026, 10, 5, 23, 30) });
        saveSkip.mockResolvedValue({ status: "ok" });

        const client = new QueryClient();
        const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children);
        const view = renderHook(() => useReviewQueue({ capabilities: {} } as never, null, false), { wrapper });

        vi.setSystemTime(new Date(2026, 10, 6, 0, 30));
        await act(async () => {
            await view.result.current.skip({ key: "octo/hello#7", number: 7, repository: "octo/hello", title: "Seven" });
        });

        expect(saveSkip.mock.calls[0]?.[0]).toEqual({ number: 7, repository: "octo/hello", until: new Date(2026, 10, 7).getTime() });
    });
});
