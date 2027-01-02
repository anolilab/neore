// @vitest-environment jsdom

/**
 * A skip lasts until the end of the day it was pressed on, whatever the list's own clock (moved on once a minute) says, and one that could not
 * be saved puts the card back where it was.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { createElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

const { host, saveSkip } = vi.hoisted(() => {
    return { host: { hasLists: false, isReading: false }, saveSkip: vi.fn() };
});

const pull = (number: number, createdAt: number) => {
    return { authorLogin: "ada", createdAt, draft: false, number, repository: "octo/hello", title: `Change ${String(number)}` };
};

vi.mock("@neore/backend/api", () => {
    return { api: new Proxy({}, { get: () => new Proxy({}, { get: () => "ref" }) }) };
});
vi.mock("@neore/backend/source-control/capabilities", () => {
    return { isHostCapabilityAvailable: (_report: unknown, name: string) => host.hasLists && name !== "inbox.reasons" };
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
        useInbox: (section: string | undefined) => {
            const items = section === "needsMyReview" ? [pull(7, 1), pull(8, 2)] : [];

            return {
                data: { pages: host.hasLists ? [{ items, status: "ok", total: items.length }] : [] },
                fetchNextPage: vi.fn(),
                hasNextPage: false,
                isError: false,
                isFetching: false,
                isFetchingNextPage: false,
                isPending: host.isReading && section === "drafts",
            };
        },
    };
});

const { useReviewQueue } = await import("./use-queue");

describe("useReviewQueue: skipping until tomorrow", () => {
    afterEach(() => {
        vi.useRealTimers();
        Object.assign(host, { hasLists: false, isReading: false });
    });

    it("puts the first card back in its place after a refused skip, also when it was skipped before every list was read", async () => {
        let refuse: ((reason: Error) => void) | undefined;
        const promise = new Promise<never>((_resolve, reject) => {
            refuse = reject;
        });

        Object.assign(host, { hasLists: true, isReading: true });
        saveSkip.mockReturnValue(promise);

        const client = new QueryClient();
        const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children);
        const view = renderHook(() => useReviewQueue({ capabilities: {} } as never, null, true), { wrapper });
        const numbers = () => view.result.current.queue.queue.map((entry) => entry.number);

        expect(numbers()).toEqual([7, 8]);

        let skipped: Promise<void> | undefined;

        act(() => {
            skipped = view.result.current.skip({ key: "octo/hello#7", number: 7, repository: "octo/hello", title: "Change 7" });
        });
        // The last list arrives while the save is under way, and the next card is the first one of the whole queue.
        host.isReading = false;
        view.rerender();
        expect(numbers()).toEqual([8]);

        await act(async () => {
            refuse?.(new Error("refused"));
            await skipped;
        });

        expect(numbers()).toEqual([7, 8]);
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
